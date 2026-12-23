/**
 * Meeting recording hooks: capture in the browser with local-first upload,
 * list and read recordings, follow transcription, and name speakers.
 *
 * A separate entry so products that do not record never load capture code.
 * The headless pieces (recorder, uploader, local stores) live in
 * `@opengeni/sdk/recordings` for hosts without React.
 */
export {
  recordingImagesChanged,
  useLiveTranscript,
  useRecorder,
  useRecording,
  useRecordingImages,
  useRecordingModels,
  useRecordingNotes,
  useRecordingPeople,
  useRecordings,
  useRecordingsClient,
  useTranscript,
} from "./hooks/use-recordings";
export type {
  AddRecordingImageInput,
  ImportRecordingAudioInput,
  UseLiveTranscriptOptions,
  UseLiveTranscriptResult,
  UseRecorderOptions,
  UseRecorderResult,
  UseRecordingOptions,
  UseRecordingResult,
  UseRecordingsOptions,
  UseRecordingsResult,
  UseRecordingNotesOptions,
  UseRecordingNotesResult,
  UseRecordingImagesOptions,
  UseRecordingImagesResult,
  UseTranscriptOptions,
  UseTranscriptResult,
} from "./hooks/use-recordings";
export type { RecordingsClientLike, RecordingsClientOverride } from "./hooks/use-recordings";
/** Dictation is a recording too: speech kept until its text is in the draft. */
export { useVoiceInput } from "./hooks/use-voice-input";
export type {
  UseVoiceInputOptions,
  UseVoiceInputResult,
  VoiceInputRecordingsClient,
  VoiceInputStatus,
} from "./hooks/use-voice-input";
export {
  activeSegmentIndex,
  defaultMeetingTitle,
  defaultSpeakerName,
  formatClock,
  formatDuration,
  groupLiveTurns,
  groupTranscriptTurns,
  interleaveAtMoments,
  interleaveUnrecordedMarks,
  meetingImageCaption,
  defaultModelTranscription,
  languageName,
  meetingHereStatus,
  meetingInterrupted,
  meetingNeverArrived,
  meetingPhase,
  meetingStatusLabel,
  meetingTitle,
  meetingUploadFailure,
  microphoneSilenceWatch,
  ownerLiveLaneName,
  recordingTranscriptImported,
  SILENT_MICROPHONE_AFTER_MS,
  SILENT_MICROPHONE_LEVEL,
  speakerColorSlots,
  speakerDisplayName,
  speakerIsNamed,
  tidyLiveText,
  tidyPartialText,
  transcribingText,
  transcriptErrorText,
  transcriptFixModel,
  transcriptNeedsCredits,
  trackSpeakerName,
  transcriptUnrecordedMarks,
  unrecordedMarkText,
  uploadWait,
  versionSummary,
  withoutLiveMicrophoneEchoes,
} from "./recordings-model";
export type {
  LiveTranscriptLine,
  LiveTranscriptTurn,
  MeetingHereStatus,
  MeetingPhase,
  MicrophoneSilence,
  TranscriptItem,
  TranscriptTurn,
  TranscriptUnrecordedMark,
} from "./recordings-model";
export {
  prepareRecordingsForSignOut,
  recordingOwnerKey,
  registerLiveRecordingCapture,
  setSignOutRecordingsPrompt,
} from "./meetings/sign-out-recordings";
export type {
  LiveRecordingCapture,
  SignOutRecordingsChoice,
  SignOutRecordingsPrompt,
} from "./meetings/sign-out-recordings";
