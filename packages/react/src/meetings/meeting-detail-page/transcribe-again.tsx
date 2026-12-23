import type { Recording, RecordingTranscriptionModel } from "@opengeni/contracts";
import { useEffect, useState } from "react";
import { regionRestrictedText } from "../../inference-region";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { formatDuration, transcriptErrorText, type useRecordingModels } from "../../recordings";
import { Field, FieldStack, TextInput } from "../../ui/field";
import { FormDialog } from "../../ui/form-dialog";
import { Notice } from "../../ui/notice";
import { NativeSelect, type SelectOption } from "../../ui/select-menu";
import { DETECT_LANGUAGE, meetingLanguageOptions } from "../meeting-languages";
import { useShowTranscriptionModels } from "../transcription-model-names";
import { defaultText } from "./dialogs";
import { startErrorText } from "./errors";

/**
 * The models "Transcribe again" offers. One that can't be used says why:
 * "Not supported in EU" when EU-only switched it off, otherwise what to connect.
 */
export function transcribeAgainModelOptions(
  models: readonly Pick<
    RecordingTranscriptionModel,
    | "providerId"
    | "providerName"
    | "model"
    | "name"
    | "available"
    | "unavailableReason"
    | "usdPerHour"
  >[],
  msg: OpenGeniText = defaultText,
): SelectOption[] {
  return models.map((entry) => ({
    value: `${entry.providerId}/${entry.model}`,
    label: entry.name,
    meta:
      entry.usdPerHour !== null
        ? msg("meetings.detailPage.valuePerHour", { value: entry.usdPerHour.toFixed(2) })
        : entry.providerName,
    disabled: !entry.available,
    disabledReason: entry.available
      ? undefined
      : (regionRestrictedText(msg, entry.unavailableReason) ??
        msg("meetings.detailPage.connectProvidernameFirst", { providerName: entry.providerName })),
  }));
}

/**
 * What transcribing a meeting again costs at a model's hourly price. Each
 * recorded track (a microphone beside computer audio, say) is transcribed and
 * billed on its own, so a two-track hour costs two hours.
 */
export function transcribeAgainEstimate(
  recording: Pick<Recording, "durationMilliseconds" | "tracks">,
  usdPerHour: number | null | undefined,
): { usd: number; tracks: number } | null {
  if (usdPerHour == null) return null;
  const recorded = recording.tracks.filter(
    (track) => track.chunkCount > 0 && track.durationMilliseconds > 0,
  );
  const milliseconds =
    recorded.length > 0
      ? recorded.reduce((total, track) => total + track.durationMilliseconds, 0)
      : recording.durationMilliseconds;
  if (milliseconds <= 0) return null;
  return { usd: (usdPerHour * milliseconds) / 3_600_000, tracks: Math.max(1, recorded.length) };
}

export function TranscribeAgainDialog({
  open,
  recording,
  models,
  defaultModel,
  replacesPending,
  onClose,
  onRun,
}: {
  open: boolean;
  recording: Recording;
  models: ReturnType<typeof useRecordingModels>["models"];
  defaultModel: ReturnType<typeof useRecordingModels>["defaultModel"];
  /** A transcript is still being made; this one replaces it. */
  replacesPending: boolean;
  onClose: () => void;
  onRun: (options: {
    /** Without a provider and model the server takes the default. */
    providerId?: string;
    model?: string;
    /** Null detects it, even when the workspace names a meeting language. */
    language: string | null;
    /** How many people speak; speaker detection finds that many. */
    speakers?: number;
  }) => Promise<void>;
}) {
  const msg = useOpenGeniText();
  const showModels = useShowTranscriptionModels();
  const showPurchasePrompts = useShowPurchasePrompts();
  const current = recording.transcript;
  // Someone who can't see the models can't choose one either: the default runs.
  const initialModel =
    current && showModels
      ? `${current.providerId}/${current.model}`
      : defaultModel
        ? `${defaultModel.providerId}/${defaultModel.model}`
        : "";
  const [model, setModel] = useState(initialModel);
  const [language, setLanguage] = useState<string>(
    recording.transcription.language ?? DETECT_LANGUAGE,
  );
  const initialSpeakers = recording.transcription.speakers ?? recording.transcription.maxSpeakers;
  const [speakers, setSpeakers] = useState(initialSpeakers ? String(initialSpeakers) : "");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setModel(initialModel);
      setError(null);
    }
  }, [open, initialModel]);
  const modelOptions = transcribeAgainModelOptions(models, msg);
  const selected = models.find((entry) => `${entry.providerId}/${entry.model}` === model);
  const estimate = transcribeAgainEstimate(recording, selected?.usdPerHour);
  const duration = formatDuration(recording.durationMilliseconds, msg);
  const languageOptions = meetingLanguageOptions(language, undefined, msg);
  const speakerCount = speakers.trim() ? Number(speakers) : undefined;
  const speakersInvalid =
    speakerCount !== undefined &&
    (!Number.isInteger(speakerCount) || speakerCount < 1 || speakerCount > 32);
  // Speakers come from the model, or from Opengeni's own speaker detection
  // when this deployment has it (it made the current transcript's).
  const tellsSpeakersApart =
    selected?.capabilities.diarization === true || current?.diarization === "ours";
  // With no model to look at, say so when none of them can run.
  const batchModels = models.filter((entry) => entry.capabilities.batch);
  const nothingRuns =
    !showModels && batchModels.length > 0 && !batchModels.some((entry) => entry.available);
  const costHint =
    estimate !== null
      ? estimate.usd < 0.01
        ? msg("meetings.detailPage.aboutLessThan001", { duration })
        : estimate.tracks > 1
          ? msg("meetings.detailPage.aboutEstimateForTracks", {
              estimate: estimate.usd.toFixed(2),
              duration,
              count: estimate.tracks,
            })
          : msg("meetings.detailPage.aboutEstimateForThisDuration", {
              estimate: estimate.usd.toFixed(2),
              duration,
            })
      : undefined;
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={msg("meetings.detailPage.transcribeAgain")}
      description={
        replacesPending
          ? msg("meetings.detailPage.replacesTheTranscriptBeingMade")
          : msg("meetings.detailPage.makesANewTranscriptNotesToo")
      }
      submitLabel={msg("meetings.detailPage.transcribe")}
      pendingLabel={msg("meetings.detailPage.starting")}
      submitDisabled={
        speakersInvalid || (showModels ? !selected || !selected.available : nothingRuns)
      }
      error={error}
      onSubmit={async () => {
        if (showModels && !selected) return false;
        try {
          await onRun({
            ...(showModels && selected
              ? { providerId: selected.providerId, model: selected.model }
              : {}),
            language: language === DETECT_LANGUAGE ? null : language,
            ...(speakerCount !== undefined && tellsSpeakersApart ? { speakers: speakerCount } : {}),
          });
        } catch (cause) {
          setError(
            startErrorText(cause, { msg, showModels, showPurchasePrompts }) ??
              msg("meetings.detailPage.couldnTStartTranscribing"),
          );
          return false;
        }
      }}
      onSubmitted={onClose}
    >
      <FieldStack>
        {showModels ? (
          <Field label={msg("meetings.detailPage.model")} hint={costHint}>
            <NativeSelect options={modelOptions} value={model} onValueChange={setModel} />
          </Field>
        ) : nothingRuns ? (
          <Notice tone="failed">
            {regionRestrictedText(
              msg,
              batchModels.find((entry) => entry.unavailableReason)?.unavailableReason,
            ) ??
              transcriptErrorText(
                "missing_provider_key",
                msg,
                { modelName: "", providerName: "", funding: batchModels[0]?.funding },
                showPurchasePrompts,
                false,
              )}
          </Notice>
        ) : null}
        <Field
          label={msg("meetings.detailPage.language")}
          hint={msg("meetings.detailPage.setItWhenTheMeeting")}
        >
          <NativeSelect options={languageOptions} value={language} onValueChange={setLanguage} />
        </Field>
        {tellsSpeakersApart ? (
          <Field
            label={msg("meetings.detailPage.numberOfSpeakers")}
            optional
            hint={msg("meetings.detailPage.leaveEmptyToLetThe")}
            error={speakersInvalid ? msg("meetings.detailPage.enterAWholeNumberFrom") : undefined}
          >
            <TextInput
              inputMode="numeric"
              value={speakers}
              placeholder={msg("meetings.detailPage.auto")}
              onChange={(event) => setSpeakers(event.target.value.replace(/[^0-9]/gu, ""))}
              className="max-w-24"
            />
          </Field>
        ) : null}
        {!showModels && !nothingRuns && costHint ? (
          <p className="text-xs leading-4.5 text-og-fg-muted">{costHint}</p>
        ) : null}
      </FieldStack>
    </FormDialog>
  );
}
