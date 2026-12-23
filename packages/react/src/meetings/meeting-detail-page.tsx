/**
 * One meeting's own page: back to Meetings, the title with who can see it,
 * Summary · Transcript · Notepad under it, then the player and the open tab.
 * Summary is the written notes (with mention chips and Copy), Transcript the
 * turns as speaker bubbles, Notepad what people jotted down; Summary and
 * Transcript end with "Ask about this meeting" when the host answers it. The
 * quiet card on the right names the speakers and says which transcript
 * version this is, with Transcribe again.
 *
 * Until the transcript exists the page says where the meeting is: still
 * recording here (with Pause and Stop, so taking notes never hides it), not
 * finished yet on another device, transcribing, or failed with the reason and
 * what to try. Audio uploads while it records, so after Stop it reads
 * Transcribing, not Uploading.
 */
import {
  MeetingDetailPageForRecording,
  type MeetingDetailPageProps,
} from "./meeting-detail-page/recording";
import { MeetingsOverlayScope } from "./overlay-scope";
import { TranscriptionModelNamesProvider } from "./transcription-model-names";

export { type MeetingShareTarget, meetingShareTargets } from "./meeting-detail-page/dialogs";
export { openingMeetingTab, type MeetingDetail } from "./meeting-detail-page/recording";
export {
  transcribeAgainModelOptions,
  transcribeAgainEstimate,
} from "./meeting-detail-page/transcribe-again";

/**
 * Each meeting starts fresh, even when the host keeps the page mounted and
 * only changes `recordingId`: its own opening tab, drafts and dialogs.
 */
export function MeetingDetailPage(props: MeetingDetailPageProps) {
  return (
    <MeetingsOverlayScope>
      <TranscriptionModelNamesProvider show={props.showTranscriptionModels}>
        <MeetingDetailPageForRecording key={props.recordingId} {...props} />
      </TranscriptionModelNamesProvider>
    </MeetingsOverlayScope>
  );
}
