import type {
  Recording,
  RecordingTranscriptVersion,
  RecordingTranscriptionModel,
} from "@opengeni/contracts";
import { CreditCardIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import {
  type MeetingHereStatus,
  languageName,
  meetingInterrupted,
  meetingNeverArrived,
  meetingPhase,
  meetingUploadFailure,
  transcribingText,
  transcriptErrorText,
  transcriptFixModel,
  transcriptNeedsCredits,
  uploadWait,
  versionSummary,
} from "../../recordings";
import { Button } from "../../ui/button";
import { Notice } from "../../ui/notice";
import type { MeetingRecorder } from "../recorder-context";
import { RecordingBar, uploadFailureReason, useOnline } from "../recorder-panel";
import { useShowTranscriptionModels } from "../transcription-model-names";
import { defaultText } from "./dialogs";
import { startErrorText } from "./errors";
import type { ModelAbout } from "./share-menu";

export const SPINNER = (
  <LoaderCircleIcon
    aria-hidden="true"
    className="size-4 animate-og-tw-spin motion-reduce:animate-none"
  />
);

/** What fixes a failed transcript, besides transcribing it again from the dialog. */
export type TranscriptFixes = {
  /** The models this workspace can transcribe with, to pick the direct fix from. */
  models: readonly RecordingTranscriptionModel[];
  /** Transcribe it now with another model, the one-click fix. */
  onTranscribeWith: (model: RecordingTranscriptionModel) => Promise<void>;
  /** Opens where credits are bought; absent when this person can't buy them. */
  onOpenBilling?: (() => void) | undefined;
  /** Opens where models are connected; absent when this person can't connect them. */
  onConnectModels?: (() => void) | undefined;
};

/**
 * A failed transcript's actions: one direct fix (another model that works
 * here, else adding credits or connecting a model), then Transcribe again,
 * which tries once more with any model once the cause is fixed. Where the host
 * hides models there is no other one to offer: Transcribe again takes the
 * default.
 */
function FailedTranscriptActions({
  version,
  about,
  fixes,
  onRetry,
  retryLabel,
}: {
  version: RecordingTranscriptVersion | null;
  about: ModelAbout | null;
  fixes: TranscriptFixes;
  onRetry: () => void;
  /** The retry button's label; "Transcribe again" by default. */
  retryLabel?: string | undefined;
}) {
  const msg = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const showModels = useShowTranscriptionModels();
  const [running, setRunning] = useState(false);
  const code = version?.errorCode ?? null;
  const switchTo = showModels ? transcriptFixModel(code, version, fixes.models) : null;
  const connect =
    !switchTo &&
    (code === "missing_provider_key" || code === "provider_unauthorized") &&
    about?.funding !== "deployment"
      ? fixes.onConnectModels
      : undefined;
  const upgrade = code === "subscription_plan_required";
  const billing =
    showPurchasePrompts && !switchTo && (transcriptNeedsCredits(code) || upgrade)
      ? fixes.onOpenBilling
      : undefined;
  return (
    <span className="flex flex-wrap gap-2">
      {switchTo ? (
        <Button
          type="button"
          size="sm"
          disabled={running}
          onClick={() => {
            setRunning(true);
            void fixes
              .onTranscribeWith(switchTo)
              .catch((error: unknown) => {
                toast.error(msg("meetings.detailPage.couldnTStartTranscribing"), {
                  description: startErrorText(error, { msg, showModels, showPurchasePrompts }),
                });
              })
              .finally(() => setRunning(false));
          }}
        >
          {running ? SPINNER : null}
          {msg("meetings.detailPage.transcribeWithModel", { modelName: switchTo.name })}
        </Button>
      ) : billing ? (
        <Button type="button" size="sm" onClick={billing}>
          <CreditCardIcon aria-hidden="true" />
          {msg(upgrade ? "meetings.detailPage.upgradeToPro" : "meetings.detailPage.addCredits")}
        </Button>
      ) : connect ? (
        <Button type="button" size="sm" onClick={connect}>
          {msg(
            showModels
              ? "meetings.detailPage.connectAModel"
              : "meetings.detailPage.connectTranscription",
          )}
        </Button>
      ) : null}
      <Button type="button" size="sm" variant="outline" disabled={running} onClick={onRetry}>
        {retryLabel ?? msg("meetings.detailPage.transcribeAgain")}
      </Button>
    </span>
  );
}

/** Why an upload failed, in the words of a transcript failure when it has the same cause. */
function uploadFailureText(
  failure: { code: string; message: string } | null,
  msg: OpenGeniText,
  showPurchasePrompts: boolean,
  showModels: boolean,
): string {
  if (!failure) return msg("meetings.detailPage.theAudioCouldnTBeUploaded");
  if (
    transcriptNeedsCredits(failure.code) ||
    (!showPurchasePrompts && failure.code === "subscription_plan_required")
  )
    return transcriptErrorText(failure.code, msg, null, showPurchasePrompts, showModels);
  // The server's own reason can name a model or its provider.
  if (!showModels) return uploadFailureReason(failure.message, msg, false);
  // The notice's title already says the upload failed; the server's reason
  // reads as the first sentence of its text.
  const reason = failure.message.trim();
  if (!reason) return msg("meetings.detailPage.theAudioCouldnTBeUploaded");
  return /[.!?]$/.test(reason) ? reason : `${reason}.`;
}

export function PhaseNotice({
  recording,
  recorder,
  here,
  recordingElsewhere,
  modelOf,
  fixes,
  onRetry,
  onAddImage,
}: {
  recording: Recording;
  recorder: MeetingRecorder | null;
  /** What this device's recorder knows about the meeting; null when it isn't recording it. */
  here: MeetingHereStatus | null;
  /** It's captured on another device with the live preview on. */
  recordingElsewhere: boolean;
  /** The version's model and its provider, when the workspace's list has it. */
  modelOf: (version: RecordingTranscriptVersion) => ModelAbout | null;
  fixes: TranscriptFixes;
  onRetry: (() => void) | undefined;
  /** Pins a picture to the moment being recorded; absent when this viewer can't. */
  onAddImage?: (() => void) | undefined;
}) {
  const msg = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const showModels = useShowTranscriptionModels();
  const online = useOnline();
  const phase = meetingPhase(recording);
  if (phase.kind === "uploading" && recorder && (here === "recording" || here === "paused")) {
    return <RecordingBar recorder={recorder} onAddImage={onAddImage} />;
  }
  if (phase.kind === "uploading" && here === "waiting_for_connection") {
    const upload =
      recorder?.recordingId === recording.id ? recorder.upload : recorder?.uploads?.[recording.id];
    return (
      <Notice tone="waiting" live="polite">
        {uploadWait(upload, online) === "blocked"
          ? msg("meetings.recorderPanel.cantUploadRightNowThe")
          : msg("meetings.recorderPanel.notUploadingNoConnectionThe")}
      </Notice>
    );
  }
  if (phase.kind === "uploading" && recorder && here === "upload_failed") {
    // The audio stays on this device: once the cause is fixed, the same upload carries on.
    return (
      <Notice
        tone="failed"
        title={msg("meetings.detailPage.theUploadDidnTFinish")}
        live="polite"
        actionLayout="responsive"
        action={
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              // The uploader holding it was closed: reloading starts a new one.
              if (!recorder.retryUpload(recording.id)) {
                toast.error(msg("meetings.detailPage.couldnTTryAgainReload"));
              }
            }}
          >
            {msg("meetings.detailPage.tryAgain")}
          </Button>
        }
      >
        {msg("meetings.detailPage.uploadFailureKeptHere", {
          reason: uploadFailureText(
            meetingUploadFailure(recorder, recording.id),
            msg,
            showPurchasePrompts,
            showModels,
          ),
        })}
      </Notice>
    );
  }
  if (phase.kind === "uploading" && here === "uploading") {
    return (
      <Notice tone="waiting" icon={SPINNER} live="polite">
        {msg("meetings.detailPage.uploadingFromThisDevice")}
      </Notice>
    );
  }
  if (phase.kind === "uploading" && here !== "transcribing") {
    // Nothing on this device can move it along: say where the audio is and what finishes it.
    return recordingElsewhere ? (
      <Notice
        tone="waiting"
        icon={SPINNER}
        title={msg("meetings.detailPage.notFinishedYet")}
        live="polite"
      >
        {msg("meetings.detailPage.itSStillBeingRecorded")}
      </Notice>
    ) : (
      <Notice tone="waiting" title={msg("meetings.detailPage.notFinishedYet")} live="polite">
        {msg("meetings.detailPage.theAudioIsOnThe")}
      </Notice>
    );
  }
  if (phase.kind === "transcribing" || phase.kind === "uploading") {
    return (
      <Notice tone="waiting" icon={SPINNER} live="polite">
        {transcribingText(recording.durationMilliseconds, msg)}
      </Notice>
    );
  }
  if (phase.kind === "failed") {
    const about = phase.version ? modelOf(phase.version) : null;
    const interrupted = meetingInterrupted(phase);
    return (
      <Notice
        tone="failed"
        title={msg(
          interrupted
            ? "meetings.detailPage.recordingInterrupted"
            : "meetings.detailPage.theTranscriptFailed",
        )}
        actionLayout="responsive"
        action={
          // Only its owner can fix it, and only when some audio arrived.
          onRetry && !meetingNeverArrived(phase) ? (
            <FailedTranscriptActions
              version={phase.version}
              about={about}
              fixes={fixes}
              onRetry={onRetry}
              retryLabel={
                interrupted && !phase.version
                  ? msg("meetings.detailPage.transcribeWhatArrived")
                  : undefined
              }
            />
          ) : undefined
        }
      >
        {transcriptErrorText(phase.errorCode, msg, about, showPurchasePrompts, showModels)}
      </Notice>
    );
  }
  return null;
}

export function versionLine(
  version: RecordingTranscriptVersion,
  modelName: (version: RecordingTranscriptVersion) => string,
  msg: OpenGeniText = defaultText,
  showModels = true,
): string {
  const parts = [
    msg("meetings.detailPage.versionVersionnumber", { versionNumber: version.versionNumber }),
    // Without its model, when it was made tells one version from another.
    ...(showModels
      ? [modelName(version)]
      : versionSummary({ ...version, languages: [] }, null, msg.locale, msg, false)),
  ];
  if (version.state === "queued" || version.state === "processing")
    parts.push(msg("meetings.detailPage.transcribing"));
  if (version.state === "failed") parts.push(msg("meetings.detailPage.failed"));
  if (version.state === "complete" && version.languages.length > 0) {
    parts.push(version.languages.map((code) => languageName(code, msg.locale, msg)).join(", "));
  }
  return parts.join(" · ");
}

/**
 * A newer version than the one shown: still running, or failed. The current
 * transcript stays readable either way, so this is a quiet line, not a block.
 */
export function RerunNotice({
  versions,
  shownVersionNumber,
  modelName,
  modelOf,
  fixes,
  onRetry,
}: {
  versions: readonly RecordingTranscriptVersion[];
  shownVersionNumber: number;
  modelName: (version: RecordingTranscriptVersion) => string;
  modelOf: (version: RecordingTranscriptVersion) => ModelAbout | null;
  fixes: TranscriptFixes;
  onRetry: (() => void) | undefined;
}) {
  const msg = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const showModels = useShowTranscriptionModels();
  const newest = versions.reduce<RecordingTranscriptVersion | null>(
    (best, entry) => (!best || entry.versionNumber > best.versionNumber ? entry : best),
    null,
  );
  if (!newest || newest.versionNumber <= shownVersionNumber) return null;
  if (newest.state === "queued" || newest.state === "processing") {
    return (
      <Notice tone="waiting" icon={SPINNER} live="polite">
        {showModels
          ? msg("meetings.detailPage.transcribingAgainWithModelnameThis", {
              modelName: modelName(newest),
            })
          : msg("meetings.detailPage.transcribingAgainNewVersion")}
      </Notice>
    );
  }
  if (newest.state === "failed") {
    return (
      <Notice
        tone="failed"
        title={msg("meetings.detailPage.transcribingAgainFailed")}
        actionLayout="responsive"
        action={
          onRetry ? (
            <FailedTranscriptActions
              version={newest}
              about={modelOf(newest)}
              fixes={fixes}
              onRetry={onRetry}
            />
          ) : undefined
        }
      >
        {msg("meetings.detailPage.transcripterrortextThisVersionIsUnchanged", {
          transcriptErrorText: transcriptErrorText(
            newest.errorCode,
            msg,
            modelOf(newest),
            showPurchasePrompts,
            showModels,
          ),
        })}
      </Notice>
    );
  }
  return null;
}
