import { RecordingAudioError } from "../recording-audio";
import { RecordingSpeakersError } from "../recording-speakers";

/** One recording's work: a transcript version, or the recording's deletion. */
export type RecordingWorkInput = {
  accountId: string;
  workspaceId: string;
  recordingId: string;
  /** Every step runs as the person who recorded, under their row-level security. */
  ownerSubjectId: string;
};

export type RecordingTranscriptInput = RecordingWorkInput & {
  versionId: string;
  /** The workflow's own lease name, so a retry takes its lease back. */
  processingOwner: string;
};

export type RecordingTranscriptOutcome = (
  | { outcome: "complete" }
  | { outcome: "failed"; errorCode: string }
  | { outcome: "skipped" }
) & {
  /**
   * A dictation is deleted this long after its transcript settles, when its
   * owner hasn't already taken the text and deleted it.
   */
  expireAfterMilliseconds?: number;
};

/** A failure the workflow should not retry; the version is failed with this code. */
export class PermanentRecordingFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** A step's program was stopped from outside, so the attempt is retried. */
export function isInterruption(error: unknown): boolean {
  return (
    (error instanceof RecordingAudioError && error.code === "interrupted") ||
    (error instanceof RecordingSpeakersError && error.interrupted)
  );
}
