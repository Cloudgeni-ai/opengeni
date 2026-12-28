import type {
  CreateRecordingRequest,
  RecordingCapturePurpose,
  RecordingCaptureSource,
  RecordingCreateTitleSource,
  RecordingTranscriptionRequest,
  RecordingVisibility,
} from "@opengeni/contracts";
import type { DesktopSystemAudioErrorCode } from "../desktop-bridge";
import type { LiveTranscriptTrackSnapshot, LiveWebSocketConstructor } from "../recording-live";
import type { SystemAudioKind, SystemAudioSource } from "./system-audio";
import type {
  RecordingChunkStore,
  RecordingTransport,
  RecordingUploadStatus,
} from "./upload-types";
import type { RecordingUploader } from "./uploader";

// --- Capture -------------------------------------------------------------------

export type RecorderState =
  | "idle"
  | "starting"
  | "recording"
  | "paused"
  | "stopping"
  | "stopped"
  | "failed";

export type RecorderSnapshot = {
  state: RecorderState;
  recordingId: string | null;
  /** The title given at start or by {@link Recorder.rename}; null or absent when none was. */
  title?: string | null;
  /** Recorded time, excluding pauses. */
  elapsedMilliseconds: number;
  /**
   * Why capture is paused: the person paused it, or the system took the
   * microphone (a phone call, another app), in which case capture resumes by
   * itself when it can. Null or absent while not paused.
   */
  pauseReason?: "person" | "interruption" | null;
  tracks: Array<{
    trackNumber: number;
    source: RecordingCaptureSource;
    label: string;
    /**
     * Its device went away mid-recording, so nothing is recorded on it:
     * `reconnecting` while a microphone that was unplugged or turned off waits
     * for one to open (it records on by itself as soon as one does), `stopped`
     * when it can't come back: the person stopped sharing tab or computer
     * audio, or the browser no longer lets the page use the microphone.
     * Absent while it records.
     */
    lost?: RecorderTrackLoss;
    /**
     * A microphone that has delivered nothing but digital silence for
     * {@link SILENT_MICROPHONE_AFTER_MS} since it opened, even after the
     * recorder opened it again by itself: it is muted, switched off by the
     * system, or its connection never came up (a Bluetooth headset's
     * microphone sometimes doesn't). Absent once it delivers any sound.
     */
    silent?: true;
  }>;
  upload: RecordingUploadStatus | null;
  error: {
    code: RecorderErrorCode;
    message: string;
    /**
     * Why the desktop app couldn't record computer audio, with
     * system_audio_unavailable from a desktop source. Show your own words for
     * it; message is the app's English sentence.
     */
    reason?: DesktopSystemAudioErrorCode;
  } | null;
  /**
   * The live transcript per track while `liveTranscript` is on, else null
   * or absent. A preview only; it never affects the recording.
   */
  live?: readonly LiveTranscriptTrackSnapshot[] | null;
};

export type RecorderErrorCode =
  | "microphone_denied"
  | "microphone_unavailable"
  | "system_audio_unavailable"
  | "system_audio_not_shared"
  | "unsupported"
  | "capture_failed"
  | "upload_failed";

export type RecorderOptions = {
  client: RecordingTransport;
  workspaceId: string;
  /** Who records; see {@link StoredRecording.ownerId}. */
  ownerId?: string;
  /**
   * meeting (the default), or dictation: speech recorded to type it, kept
   * private, transcribed with the workspace's voice input and never listed
   * in Meetings. A dictation records the microphone only.
   */
  purpose?: RecordingCapturePurpose;
  /** Defaults to IndexedDB, so nothing is lost on reload. */
  store?: RecordingChunkStore;
  /** Share one uploader between recorders; one is created otherwise. */
  uploader?: RecordingUploader;
  /** Leave it out unless the person gave one; Opengeni then names the meeting. */
  title?: string;
  /** `app` when `title` is your app's guess, such as the call app's name; see CreateRecordingRequest. */
  titleSource?: RecordingCreateTitleSource;
  visibility?: RecordingVisibility;
  externalRef?: string;
  metadata?: CreateRecordingRequest["metadata"];
  /**
   * The owner's calendar event the meeting is of, such as one from
   * `listUpcomingMeetings` that the person joined; it names the meeting.
   */
  calendarEvent?: CreateRecordingRequest["calendarEvent"];
  /**
   * The app the recorded call is in, such as "Slack" or "Zoom", when your app
   * noticed it; not a browser. See CreateRecordingRequest.
   */
  callApp?: CreateRecordingRequest["callApp"];
  transcription?: RecordingTranscriptionRequest;
  /**
   * The person recording's name, as your app knows it: their microphone's
   * name in the transcript when computer or tab audio is recorded beside it
   * and Opengeni has no name for them.
   */
  ownerName?: string;
  /** Microphone constraints; false records no microphone. Default: on. */
  microphone?: boolean | MediaTrackConstraints;
  /**
   * Also record other apps' audio (in a desktop app) or a tab's or the
   * screen's audio (Chromium browsers) as its own track. Default: off.
   */
  systemAudio?: boolean;
  /**
   * Where that audio comes from. Default: the desktop app's capture inside an
   * Opengeni desktop app, otherwise the browser's share prompt.
   */
  systemAudioSource?: SystemAudioSource;
  /** How often a chunk is cut and saved. Default 5 seconds. */
  timesliceMilliseconds?: number;
  /** Keep the screen awake while recording on phones. Default: on. */
  keepAwake?: boolean;
  /**
   * Also stream each track to the workspace's live speech model and show
   * what is said in `snapshot.live` as it is said. The provider bills the
   * streamed audio. Needs the client's live calls. Default: off.
   */
  liveTranscript?: boolean;
  /** The WebSocket the live transcript connects with. Defaults to the global one. */
  liveWebSocket?: LiveWebSocketConstructor;
  onChange?: (snapshot: RecorderSnapshot) => void;
};

export type Recorder = {
  readonly snapshot: RecorderSnapshot;
  start(): Promise<void>;
  pause(): void;
  resume(): void;
  /** Stop capture; resolves when the server has every chunk and transcription has started. */
  stop(options?: { signal?: AbortSignal }): Promise<RecordingUploadStatus | null>;
  /** Stop and throw everything away, local and on the server's side of the upload. */
  discard(): Promise<void>;
  /**
   * Rename the recording being made, also while offline: the title reaches
   * the server with the upload.
   */
  rename(title: string): Promise<void>;
  /** Current input level per track, 0 to 1, for a meter. */
  levels(): Record<number, number>;
  /**
   * Open a stopped track's source again and record on in it, for a click:
   * the browser asks again what to share, or for the microphone. Rejects with
   * a {@link RecorderCaptureError} when it can't; the track stays stopped.
   * Absent where tracks don't drop.
   */
  reconnect?(trackNumber: number): Promise<void>;
  /**
   * The live audio of one track while recording, for a waveform; null when
   * not recording, or on platforms that don't expose their capture.
   */
  inputStream?(trackNumber: number): MediaStream | null;
};

/**
 * One platform's capture for the recorder hooks: the browser's by default
 * ({@link browserRecorderPlatform}); a native app passes its own.
 */
export type RecorderPlatform = {
  /** This device can record audio at all. */
  supported: boolean;
  /** This device can record a tab's or the system's audio as its own track. */
  systemAudioSupported: boolean;
  /**
   * How system audio is recorded here: `desktop` records other apps' audio
   * directly; `display` asks the browser to share a tab or screen with its
   * audio. Null when it can't be.
   */
  systemAudioKind?: SystemAudioKind | null;
  createRecorder(options: RecorderOptions): Recorder;
  /** Used for the presigned uploads. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** The local store chunks wait in until the server has them. */
  createStore(): RecordingChunkStore;
  /** Recordings a live recorder in this app still owns, which resuming leaves alone. */
  isCaptureActive?(recordingId: string): Promise<boolean>;
  /** Save what a capture cut short (a crash, a killed app) left half-written, before resuming. */
  recover?(store: RecordingChunkStore): Promise<void>;
};

/** @deprecated Use {@link RecorderState}. */
export type BrowserRecorderState = RecorderState;

/** @deprecated Use {@link RecorderSnapshot}. */
export type BrowserRecorderSnapshot = RecorderSnapshot;

/** @deprecated Use {@link RecorderErrorCode}. */
export type BrowserRecorderErrorCode = RecorderErrorCode;

/** @deprecated Use {@link RecorderOptions}. */
export type BrowserRecorderOptions = RecorderOptions;

/** @deprecated Use {@link Recorder}. */
export type BrowserRecorder = Recorder;

/** Why a track records nothing right now; see `RecorderSnapshot`'s tracks. */
export type RecorderTrackLoss = "reconnecting" | "stopped";

/** Why a recorder couldn't open one of its audio sources. */
export class RecorderCaptureError extends Error {
  constructor(
    readonly code: RecorderErrorCode,
    message: string,
    /** The desktop app's reason, when computer audio couldn't be recorded. */
    readonly reason?: DesktopSystemAudioErrorCode,
  ) {
    super(message);
    this.name = "RecorderCaptureError";
  }
}
