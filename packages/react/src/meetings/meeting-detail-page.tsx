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
import { useOpenGeniText, createOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { regionRestrictedText } from "../inference-region";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AudioLinesIcon,
  CheckIcon,
  ChevronDownIcon,
  CreditCardIcon,
  ImagePlusIcon,
  LayersIcon,
  LoaderCircleIcon,
  LockIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { toast } from "sonner";
import { userErrorText } from "../ui/api-error";
import {
  recordingTranscriptImported,
  type Recording,
  type RecordingNote,
  type RecordingImage,
  type RecordingPerson,
  type RecordingTranscriptVersion,
  type RecordingTranscriptionModel,
} from "@opengeni/contracts";
import { meetingSharingDecision, meetingSharingTargets } from "@opengeni/contracts";
import {
  activeSegmentIndex,
  defaultSpeakerName,
  formatDuration,
  languageName,
  meetingHereStatus,
  meetingInterrupted,
  meetingNeverArrived,
  meetingPhase,
  meetingUploadFailure,
  ownerLiveLaneName,
  speakerColorSlots,
  speakerDisplayName,
  speakerIsNamed,
  meetingTitle,
  transcribingText,
  transcriptErrorText,
  transcriptFixModel,
  transcriptNeedsCredits,
  uploadWait,
  useRecording,
  useRecordingModels,
  useRecordingNotes,
  useRecordingImages,
  useRecordingPeople,
  useRecordingsClient,
  useLiveTranscript,
  useTranscript,
  type MeetingHereStatus,
  type RecordingsClientOverride,
} from "../recordings";
import { isKeepingRecordingAudio } from "../hooks/use-recordings";

import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import {
  DetailAside,
  DetailAsideItem,
  DetailMeta,
  DetailPage,
  DetailPageBody,
  DetailPageHeader,
} from "../ui/detail-page";
import { DetailSection } from "../ui/detail-sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { EmptyState } from "../ui/empty-state";
import { ErrorMessage } from "../ui/error-message";
import { Field, FieldStack, TextInput } from "../ui/field";
import { FormDialog } from "../ui/form-dialog";
import { MoreMenu } from "../ui/page-actions";
import { Notice } from "../ui/notice";
import { formatAbsoluteTime } from "../ui/relative-time";
import { SegmentedControl } from "../ui/segmented-control";
import { NativeSelect, type SelectOption } from "../ui/select-menu";
import { Skeleton } from "../ui/skeleton";
import { cn } from "../app/lib/utils";
import {
  WorkspaceReachFields,
  type ReachWorkspace,
  type WorkspaceReach,
} from "../app/components/workspace-reach";

import { DeleteMeetingDialog } from "./delete-meeting-dialog";
import { DETECT_LANGUAGE, meetingLanguageOptions } from "./meeting-languages";
import {
  MeetingPlayer,
  type MeetingPlayerHandle,
  type MeetingPlayerSource,
} from "./meeting-player";
import {
  MeetingTranscript,
  NewSpeakerNameDialog,
  SpeakerDot,
  SpeakerNameMenu,
  speakerIsSuggested,
  type TranscriptActions,
} from "./meeting-transcript";
import { liveSpeakerName, RecordingBar, recorderLiveLines, useOnline } from "./recorder-panel";
import { useMeetingScreenPicker } from "./screen-picker";
import { LiveTranscript, liveStatus } from "./live-transcript";
import { MeetingAsk, type MeetingAskRequest, type MeetingAskResult } from "./meeting-ask";
import { meetingMentionResolver } from "./meeting-mentions";
import { useAnnounceMeetingOnScreen } from "./meeting-on-screen";
import { useUiEventTarget } from "../app/lib/ui-events";
import {
  MeetingNotepad,
  MeetingNotesSection,
  MeetingSummary,
  meetingNotesComing,
  type MeetingNotesTranscript,
} from "./meeting-notes";
import { useMeetingRecorder, type MeetingRecorder } from "./recorder-context";
import { MeetingsOverlayScope } from "./overlay-scope";
import { StickyBarEdge, useStuckToTop } from "./sticky-bar-edge";
import { LightboxProvider } from "../timeline/screenshot-lightbox";
import {
  AddMeetingImageButton,
  MeetingImageGrid,
  useMeetingImageAdder,
  useMeetingImagePaste,
  useMeetingImagePicker,
} from "./meeting-images";

/** While a meeting records, its images are checked this often, for ones added on another device. */
const IMAGES_CAPTURING_POLL_MS = 15_000;

const defaultText = createOpenGeniText();

function errorText(error: unknown): string | undefined {
  return error instanceof Error ? userErrorText(error) : undefined;
}

function isNotFound(error: Error | null): boolean {
  return Boolean(error && /not found|404/iu.test(error.message));
}

/**
 * Fresh playback links for every prepared track. Links expire, so a failed one refetches.
 * While the meeting is processed, the player waits until every recorded track can
 * play: the first track alone sounds as if the rest (the call's side) was never recorded.
 */
function useTrackSources(
  recording: Recording | null,
  getAudio: (trackNumber: number) => Promise<{ url: string }>,
): { sources: MeetingPlayerSource[]; reload: () => void } {
  const [sources, setSources] = useState<MeetingPlayerSource[]>([]);
  const [generation, setGeneration] = useState(0);
  const state = recording?.state;
  const playable = useMemo(() => {
    const tracks = recording?.tracks ?? [];
    const partial =
      (state === "processing" && tracks.some((track) => track.chunkCount > 0 && !track.playable)) ||
      isKeepingRecordingAudio(recording);
    return partial
      ? []
      : tracks.filter((track) => track.playable).map((track) => track.trackNumber);
  }, [recording, state]);
  const key = playable.join(",");
  const getAudioRef = useRef(getAudio);
  getAudioRef.current = getAudio;
  useEffect(() => {
    if (!key) {
      setSources([]);
      return;
    }
    let cancelled = false;
    void Promise.all(
      key.split(",").map(async (value) => {
        const trackNumber = Number(value);
        try {
          const audio = await getAudioRef.current(trackNumber);
          return { trackNumber, url: audio.url };
        } catch {
          return null;
        }
      }),
    ).then((loaded) => {
      if (!cancelled) {
        setSources(loaded.filter((source): source is MeetingPlayerSource => source !== null));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [key, generation]);
  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  return { sources, reload };
}

function RenameDialog({
  open,
  title,
  onClose,
  onRename,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  onRename: (title: string) => Promise<void>;
}) {
  const msg = useOpenGeniText();
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setValue(title);
      setError(null);
    }
  }, [open, title]);
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={msg("meetings.detailPage.renameMeeting")}
      submitLabel={msg("meetings.detailPage.save")}
      pendingLabel={msg("meetings.detailPage.saving")}
      submitDisabled={!value.trim() || value.trim() === title}
      error={error}
      onSubmit={async () => {
        try {
          await onRename(value.trim());
        } catch (cause) {
          setError(errorText(cause) ?? msg("meetings.detailPage.couldnTRenameThisMeeting"));
          return false;
        }
      }}
      onSubmitted={onClose}
    >
      <FieldStack>
        <Field label={msg("meetings.detailPage.title")}>
          <TextInput
            value={value}
            maxLength={300}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
      </FieldStack>
    </FormDialog>
  );
}

/**
 * Where the owner's own Only me meeting works: the workspace that stores it
 * and their Personal workspace always, plus the ones they pick, or all of
 * their workspaces in the organization. Only they, and agent turns they
 * start, see it in any of them.
 */
function MeetingReachDialog({
  open,
  recording,
  hereId,
  workspaces,
  organizationName,
  onClose,
  onSave,
}: {
  open: boolean;
  recording: Recording;
  /** The workspace the page was opened from. */
  hereId: string;
  workspaces: readonly ReachWorkspace[];
  organizationName: string;
  onClose: () => void;
  /** Saves the other workspaces it works in (null for all), and says whether it still works here. */
  onSave: (reachWorkspaceIds: string[] | null, leavesHere: boolean) => Promise<void>;
}) {
  const msg = useOpenGeniText();
  const saved = recording.reachWorkspaceIds ?? null;
  const savedKey = saved === null ? null : saved.join(",");
  const [value, setValue] = useState<WorkspaceReach>({
    workspaceIds: saved,
    personalWorkspaces: true,
  });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setValue({
        workspaceIds: savedKey === null ? null : savedKey.split(",").filter(Boolean),
        personalWorkspaces: true,
      });
      setError(null);
    }
  }, [open, savedKey]);
  const home = recording.workspaceId;
  const here = workspaces.find((workspace) => workspace.id === hereId);
  const chosen =
    value.workspaceIds === null ? null : value.workspaceIds.filter((id) => id !== home).sort();
  // Opened from another workspace it was turned on in, which it would leave.
  const leavesHere =
    hereId !== home && here?.personal !== true && chosen !== null && !chosen.includes(hereId);
  const unchanged =
    chosen === null
      ? saved === null
      : saved !== null && [...saved].sort().join(",") === chosen.join(",");
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={msg("meetings.detailPage.availableIn")}
      description={msg("meetings.detailPage.onlyYouSeeItInThese")}
      submitLabel={msg("meetings.detailPage.save")}
      pendingLabel={msg("meetings.detailPage.saving")}
      submitDisabled={unchanged}
      error={error}
      onSubmit={async () => {
        try {
          await onSave(chosen, leavesHere);
        } catch (cause) {
          setError(errorText(cause) ?? msg("meetings.detailPage.couldnTChangeWhereItWorks"));
          return false;
        }
      }}
      onSubmitted={onClose}
    >
      <div className="flex min-w-0 flex-col gap-4">
        <WorkspaceReachFields
          owner={{ kind: "person" }}
          organizationName={organizationName}
          label={msg("meetings.detailPage.availableIn")}
          labelHidden
          value={value}
          onChange={setValue}
          workspaces={workspaces}
          hereId={hereId}
          alwaysIncluded={{ [home]: msg("meetings.detailPage.recordedThereAlwaysIncluded") }}
          // Switching from All keeps the workspace it was opened from.
          seedSelected={() => (hereId !== home && here?.personal !== true ? [hereId] : [])}
          personalWorkspaces="always"
        />
        {leavesHere ? (
          <Notice tone="info" live="polite">
            {msg("meetings.detailPage.itWillNoLongerShowHere")}
          </Notice>
        ) : null}
      </div>
    </FormDialog>
  );
}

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

function TranscribeAgainDialog({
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
    providerId: string;
    model: string;
    /** Null detects it, even when the workspace names a meeting language. */
    language: string | null;
    /** How many people speak; speaker detection finds that many. */
    speakers?: number;
  }) => Promise<void>;
}) {
  const msg = useOpenGeniText();
  const current = recording.transcript;
  const initialModel = current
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
      submitDisabled={!selected || !selected.available || speakersInvalid}
      error={error}
      onSubmit={async () => {
        if (!selected) return false;
        try {
          await onRun({
            providerId: selected.providerId,
            model: selected.model,
            language: language === DETECT_LANGUAGE ? null : language,
            ...(speakerCount !== undefined && tellsSpeakersApart ? { speakers: speakerCount } : {}),
          });
        } catch (cause) {
          setError(errorText(cause) ?? msg("meetings.detailPage.couldnTStartTranscribing"));
          return false;
        }
      }}
      onSubmitted={onClose}
    >
      <FieldStack>
        <Field
          label={msg("meetings.detailPage.model")}
          hint={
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
              : undefined
          }
        >
          <NativeSelect options={modelOptions} value={model} onValueChange={setModel} />
        </Field>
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
      </FieldStack>
    </FormDialog>
  );
}

/** A workspace a meeting can be shared with: everyone in it can open it. */
export type MeetingShareTarget = { id: string; name: string };

/**
 * Who can open a meeting: Only me, or one workspace. A meeting recorded in
 * the owner's Personal workspace can be shared with any of their team
 * workspaces; one a team workspace stores, only with that workspace. Agents
 * decide it the same way (`meetingSharingTargets`).
 */
export function meetingShareTargets(
  recording: Pick<
    Recording,
    "workspaceId" | "visibility" | "sharedWorkspaceId" | "sourceWorkspace"
  >,
  workspaces: readonly ReachWorkspace[] | undefined,
  fallbackName: string,
): { targets: MeetingShareTarget[]; current: string | null } {
  const storing = recording.workspaceId;
  const { targets, current } = meetingSharingTargets(recording, workspaces);
  return {
    targets: targets.map((id) => ({
      id,
      name:
        id === storing
          ? workspaces === undefined
            ? fallbackName
            : (workspaces.find((workspace) => workspace.id === id)?.name ??
              recording.sourceWorkspace?.name ??
              fallbackName)
          : (workspaces?.find((workspace) => workspace.id === id)?.name ?? fallbackName),
    })),
    current,
  };
}

function ShareMenu({
  targets,
  current,
  stored,
  onChange,
}: {
  targets: readonly MeetingShareTarget[];
  /** The workspace it is shared with; null for Only me. */
  current: string | null;
  /** Only me in name only: shared where nobody else sees it, so Only me still applies. */
  stored: boolean;
  onChange: (target: MeetingShareTarget | null) => void;
}) {
  const msg = useOpenGeniText();
  const shared = targets.find((target) => target.id === current) ?? null;
  const value = shared?.name ?? msg("meetings.detailPage.onlyMe");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-w-56 rounded-[10px] pointer-coarse:h-11"
          aria-label={msg("meetings.detailPage.whoCanSeeThisValue", { value })}
        >
          {shared ? <UsersIcon aria-hidden="true" /> : <LockIcon aria-hidden="true" />}
          <span className="min-w-0 truncate">{value}</span>
          <ChevronDownIcon aria-hidden="true" className="text-og-fg-subtle" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem
          onSelect={() => {
            if (current !== null || stored) onChange(null);
          }}
        >
          <LockIcon aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{msg("meetings.detailPage.onlyMe")}</span>
          {current === null ? <CheckIcon aria-hidden="true" className="text-og-accent" /> : null}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{msg("meetings.detailPage.shareWith")}</DropdownMenuLabel>
        {targets.map((target) => (
          <DropdownMenuItem
            key={target.id}
            onSelect={() => {
              if (target.id !== current) onChange(target);
            }}
          >
            <UsersIcon aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{target.name}</span>
            {target.id === current ? (
              <CheckIcon aria-hidden="true" className="text-og-accent" />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A transcript version's model and the provider it runs on, by name. */
type ModelAbout = {
  modelName: string;
  providerName: string;
  funding: string;
  /** The deployment offers no other model. */
  pinned: boolean;
};

const SPINNER = (
  <LoaderCircleIcon
    aria-hidden="true"
    className="size-4 animate-og-tw-spin motion-reduce:animate-none"
  />
);

/** What fixes a failed transcript, besides transcribing it again from the dialog. */
type TranscriptFixes = {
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
 * which tries once more with any model once the cause is fixed.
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
  const [running, setRunning] = useState(false);
  const code = version?.errorCode ?? null;
  const switchTo = transcriptFixModel(code, version, fixes.models);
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
                  description: errorText(error),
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
          {msg("meetings.detailPage.connectAModel")}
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
): string {
  if (!failure) return msg("meetings.detailPage.theAudioCouldnTBeUploaded");
  if (
    transcriptNeedsCredits(failure.code) ||
    (!showPurchasePrompts && failure.code === "subscription_plan_required")
  )
    return transcriptErrorText(failure.code, msg, null, showPurchasePrompts);
  // The notice's title already says the upload failed; the server's reason
  // reads as the first sentence of its text.
  const reason = failure.message.trim();
  if (!reason) return msg("meetings.detailPage.theAudioCouldnTBeUploaded");
  return /[.!?]$/.test(reason) ? reason : `${reason}.`;
}

function PhaseNotice({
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
        {transcriptErrorText(phase.errorCode, msg, about, showPurchasePrompts)}
      </Notice>
    );
  }
  return null;
}

function versionLine(
  version: RecordingTranscriptVersion,
  modelName: (version: RecordingTranscriptVersion) => string,
  msg: OpenGeniText = defaultText,
): string {
  const parts = [
    msg("meetings.detailPage.versionVersionnumber", { versionNumber: version.versionNumber }),
    modelName(version),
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
function RerunNotice({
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
  const newest = versions.reduce<RecordingTranscriptVersion | null>(
    (best, entry) => (!best || entry.versionNumber > best.versionNumber ? entry : best),
    null,
  );
  if (!newest || newest.versionNumber <= shownVersionNumber) return null;
  if (newest.state === "queued" || newest.state === "processing") {
    return (
      <Notice tone="waiting" icon={SPINNER} live="polite">
        {msg("meetings.detailPage.transcribingAgainWithModelnameThis", {
          modelName: modelName(newest),
        })}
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
          ),
        })}
      </Notice>
    );
  }
  return null;
}

/** The meeting page's tabs. */
type MeetingTab = "summary" | "transcript" | "notepad";

/** Summary when there are written notes to read, else Transcript. */
/**
 * Summary when the meeting has written notes, or its notes chat is writing
 * them now, so the reader waits where they will appear. Else Transcript, where
 * a meeting still being recorded or transcribed shows its live text.
 */
export function openingMeetingTab(notes: RecordingNote | null, notesComing = false): MeetingTab {
  return notes?.body.trim() || notesComing ? "summary" : "transcript";
}

/** The transcript a meeting's notes are written from: on its way, ready with lines, or neither. */
function notesTranscriptOf(recording: Recording): MeetingNotesTranscript {
  const phase = meetingPhase(recording);
  if (phase.kind === "uploading" || phase.kind === "transcribing") return "pending";
  return phase.kind === "ready" && phase.version.segmentCount > 0 ? "ready" : "none";
}

function transcriptReadyAtOf(recording: Recording): string | null {
  const phase = meetingPhase(recording);
  return phase.kind === "ready" ? phase.version.completedAt : null;
}

/** One of the host's own lines about a meeting, such as its project. */
export type MeetingDetail = { id: string; label: string; content: ReactNode };

type MeetingDetailPageProps = {
  workspaceId: string;
  recordingId: string;
  viewerSubjectId: string;
  /** The reader's name, for the people list when they name a speaker as themselves. */
  viewerName?: string;
  /** The workspace recognizes people by voice, so speakers can be suggested and voices remembered. */
  voiceRecognition?: boolean;
  /** A recordings client to use instead of the app's, for previews. */
  recordings?: RecordingsClientOverride["recordings"];
  onBack: () => void;
  /** Opens Meetings settings, where voice recognition is turned on. */
  onOpenSettings?: (() => void) | undefined;
  /**
   * Opens where this person adds credits, the fix a transcript refused for
   * credits offers when no other model works here. Omit it for someone who
   * can't buy credits.
   */
  onOpenBilling?: (() => void) | undefined;
  /**
   * Opens where models are connected, the fix for a transcript whose
   * provider isn't connected. Omit it for someone who can't connect one.
   */
  onConnectModels?: (() => void) | undefined;
  /**
   * The host's own lines about this meeting, shown first beside the
   * transcript, such as the project it belongs to.
   */
  details?: ((recording: Recording) => readonly MeetingDetail[]) | undefined;
  /**
   * The viewer's workspaces in this organization, their Personal workspace
   * marked, so they can choose where their own Only me meetings work
   * ("Available in"). Without it the page doesn't offer that choice.
   */
  reachWorkspaces?: readonly ReachWorkspace[] | undefined;
  /** The organization's name, for "Available in". */
  organizationName?: string | undefined;
  /** Opens a chat, such as the one whose agent wrote the notes. */
  onOpenChat?: ((sessionId: string) => void) | undefined;
  /**
   * Answers "Ask about this meeting", usually by starting a chat with the
   * meeting attached and the question as its first message. Without it the
   * page has no Ask input. Resolve false to keep the question in the input
   * when the host couldn't take it and has already said why.
   */
  onAsk?:
    | ((recordingId: string, question: string) => MeetingAskResult | Promise<MeetingAskResult>)
    | undefined;
};

/**
 * Each meeting starts fresh, even when the host keeps the page mounted and
 * only changes `recordingId`: its own opening tab, drafts and dialogs.
 */
export function MeetingDetailPage(props: MeetingDetailPageProps) {
  return (
    <MeetingsOverlayScope>
      <MeetingDetailPageForRecording key={props.recordingId} {...props} />
    </MeetingsOverlayScope>
  );
}

function MeetingDetailPageForRecording({
  workspaceId,
  recordingId,
  viewerSubjectId,
  viewerName,
  voiceRecognition = false,
  recordings: recordingsClient,
  onBack,
  onOpenSettings,
  onOpenBilling,
  onConnectModels,
  details,
  reachWorkspaces,
  organizationName,
  onOpenChat,
  onAsk,
}: MeetingDetailPageProps) {
  const msg = useOpenGeniText();
  const override = { workspaceId, ...(recordingsClient ? { recordings: recordingsClient } : {}) };
  const meeting = useRecording(recordingId, override);
  const recording = meeting.recording;
  const version = recording?.transcript ?? null;
  const transcriptVersionId =
    version?.state === "complete"
      ? version.id
      : meeting.versions.find((candidate) => candidate.isCurrent && candidate.state === "complete")
          ?.id;
  const transcript = useTranscript(recordingId, {
    ...override,
    ...(transcriptVersionId ? { versionId: transcriptVersionId } : {}),
    refreshKey: transcriptVersionId ?? null,
    enabled: Boolean(transcriptVersionId),
  });
  // A person's own Only me meeting from another workspace of the organization
  // keeps its people and transcribers in the workspace that stores it; one
  // shared with this workspace is read with this workspace's people.
  const home = {
    ...override,
    workspaceId: recording?.sourceWorkspace ? recording.workspaceId : workspaceId,
  };
  const people = useRecordingPeople(home);
  const models = useRecordingModels(home);
  const { client } = useRecordingsClient(override);
  const { recorder } = useMeetingRecorder();
  const online = useOnline();
  // The live preview, while a meeting is recorded and until its transcript is
  // ready: this browser's own recorder has it first; anyone else reads what
  // the recorder saved.
  const recordingHere = Boolean(recorder && recorder.recordingId === recordingId && recorder.live);
  const previewing =
    Boolean(recording?.tracks.some((track) => track.live)) &&
    !transcriptVersionId &&
    (recording?.state === "capturing" || recording?.state === "processing");
  const savedLive = useLiveTranscript(recordingId, {
    ...override,
    enabled: previewing && !recordingHere,
  });
  const player = useRef<MeetingPlayerHandle>(null);
  // The player's bar pins to the top while the page scrolls; pinned, it covers
  // the host scroller's top padding too (sticky-bar-edge.tsx).
  const [playerBar, setPlayerBar] = useState<HTMLDivElement | null>(null);
  const playerPinned = useStuckToTop(playerBar);
  const [position, setPosition] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [choosingReach, setChoosingReach] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [namingFromAside, setNamingFromAside] = useState<string | null>(null);
  const [rememberingVoice, setRememberingVoice] = useState<RecordingPerson | null>(null);
  const notes = useRecordingNotes(recordingId, override);
  // Images pinned to moments: added by the person who recorded the meeting,
  // while it records (at the recorded time) or afterwards (where playback is).
  const images = useRecordingImages(recordingId, {
    ...override,
    pollIntervalMs: recording?.state === "capturing" ? IMAGES_CAPTURING_POLL_MS : 0,
  });
  const addsImages = images.supported && recording?.ownerSubjectId === viewerSubjectId;
  const imageAdder = useMeetingImageAdder(addsImages ? images.add : null);
  const imageMoment = useRef<() => number>(() => 0);
  // The recorded time while this device records it (with or without the live
  // preview), otherwise where playback is.
  imageMoment.current = () =>
    recorder?.recordingId === recordingId &&
    (recorder.state === "recording" || recorder.state === "paused")
      ? recorder.elapsedMilliseconds
      : Math.round(position);
  const imagePosition = useCallback(() => imageMoment.current(), []);
  useMeetingImagePaste(addsImages ? imageAdder : null, imagePosition);
  const imagePicker = useMeetingImagePicker(addsImages ? imageAdder : null, imagePosition);
  // While recording in a desktop app: pick a window or screen, or still a file.
  const screenPicker = useMeetingScreenPicker(
    addsImages ? imageAdder : null,
    imagePosition,
    imagePicker.open,
  );
  const removeImage = images.remove;
  const deleteImage = useCallback(
    (image: RecordingImage) =>
      void removeImage(image.id).then(
        () => toast.success(msg("meetings.images.removed")),
        (error: unknown) =>
          toast.error(msg("meetings.images.couldntRemoveImage"), { description: errorText(error) }),
      ),
    [removeImage, msg],
  );
  const imageMarkers = useMemo(
    () => images.images.map((image) => image.positionMilliseconds),
    [images.images],
  );
  // The notes name a meeting nobody named: show that name once they arrive.
  // The name is written just after the notes, so it is read again shortly.
  const notesRevision = notes.notes?.revision ?? 0;
  const refreshMeeting = meeting.refresh;
  const awaitingName = Boolean(recording && recording.titleSource !== "person");
  const seenNotesRevision = useRef<number | null>(null);
  useEffect(() => {
    if (notes.loading) return;
    const seen = seenNotesRevision.current;
    seenNotesRevision.current = notesRevision;
    if (seen === null || seen === notesRevision || !awaitingName) return;
    void refreshMeeting();
    const again = window.setTimeout(() => void refreshMeeting(), 3_000);
    return () => window.clearTimeout(again);
  }, [notes.loading, notesRevision, awaitingName, refreshMeeting]);
  // Summary when the meeting has written notes or they are being written, else
  // Transcript: decided once the meeting and its notes load, so notes written
  // later don't move the reader.
  const [openingTab, setOpeningTab] = useState<MeetingTab | null>(null);
  const [chosenTab, setChosenTab] = useState<MeetingTab | null>(null);
  const notesTranscript = recording ? notesTranscriptOf(recording) : "none";
  const transcriptReadyAt = recording ? transcriptReadyAtOf(recording) : null;
  const notesComing = meetingNotesComing({
    transcript: notesTranscript,
    transcriptReadyAt,
    summary: notes.summary,
  });
  if (openingTab === null && !notes.loading && recording) {
    setOpeningTab(openingMeetingTab(notes.notes, notesComing && notesTranscript === "ready"));
  }
  const tab = chosenTab ?? openingTab;
  // The ⌘K menu's "Ask about this meeting": the Ask field shows on Summary and
  // Transcript, so a question from the Notepad tab moves to Summary first.
  const [askRequest, setAskRequest] = useState<MeetingAskRequest | null>(null);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const askFromMenu = useCallback((question: string | null) => {
    if (tabRef.current === "notepad") setChosenTab("summary");
    setAskRequest((current) => ({ question, nonce: (current?.nonce ?? 0) + 1 }));
  }, []);
  const recordingOnScreenHere =
    recording?.state === "capturing" &&
    ["recording", "paused"].includes(meetingHereStatus(recorder, recordingId, online) ?? "");
  useAnnounceMeetingOnScreen(
    useUiEventTarget("document"),
    recordingId,
    onAsk && recording && !recordingOnScreenHere ? askFromMenu : null,
  );
  const slots = useMemo(() => speakerColorSlots(transcript.segments), [transcript.segments]);
  const mentionTracks = recording?.tracks;
  const mentions = useMemo(
    () =>
      meetingMentionResolver({
        speakers: transcript.speakers,
        tracks: mentionTracks ?? [],
        people: people.people,
        slots,
        msg,
      }),
    [transcript.speakers, mentionTracks, people.people, slots, msg],
  );

  const { sources, reload } = useTrackSources(recording, (trackNumber) =>
    client.getRecordingTrackAudio(workspaceId, recordingId, trackNumber),
  );

  const modelName = useCallback(
    (entry: RecordingTranscriptVersion) =>
      recordingTranscriptImported(entry)
        ? msg("meetings.detailPage.importedTranscript")
        : (models.models.find(
            (candidate) =>
              candidate.providerId === entry.providerId && candidate.model === entry.model,
          )?.name ?? entry.model),
    [models.models, msg],
  );
  const modelOf = useCallback(
    (entry: RecordingTranscriptVersion): ModelAbout | null => {
      const found = models.models.find(
        (candidate) => candidate.providerId === entry.providerId && candidate.model === entry.model,
      );
      return found
        ? {
            modelName: found.name,
            providerName: found.providerName,
            funding: found.funding,
            pinned: models.pinned,
          }
        : null;
    },
    [models.models, models.pinned],
  );
  // A failed transcript's direct fix runs another model with this meeting's
  // own options; null language detects it, as Transcribe again does.
  const rerunMeeting = meeting.rerun;
  const shownTranscription = recording?.transcription;
  const fixes: TranscriptFixes = {
    models: models.models,
    onTranscribeWith: async (model) => {
      const { providerId: _provider, model: _model, ...options } = shownTranscription ?? {};
      await rerunMeeting({
        ...options,
        providerId: model.providerId,
        model: model.model,
        language: options.language ?? null,
      });
    },
    onOpenBilling,
    onConnectModels,
  };

  const createPerson = people.create;
  const { rememberVoice, forgetVoice } = people;
  const refreshTranscript = transcript.refresh;
  const rejectSuggestion = transcript.rejectSuggestion;
  const nameSpeaker = transcript.nameSpeaker;
  const transcriptSpeakers = transcript.speakers;
  const peopleList = people.people;
  // Naming reads the people list right after a person was created, before
  // the list has rerendered with them.
  const latestPeople = useRef(peopleList);
  latestPeople.current = peopleList;
  const createdPeople = useRef(new Map<string, RecordingPerson>());
  const offeredVoices = useRef(new Set<string>());
  // Without voice recognition a name is only for this meeting; say so once,
  // the first time someone is named here.
  const toldNotRemembered = useRef(false);
  const tellNotRemembered = useCallback(() => {
    if (voiceRecognition || toldNotRemembered.current) return;
    toldNotRemembered.current = true;
    toast(msg("meetings.detailPage.namesArenTSuggestedIn"), {
      description: msg("meetings.detailPage.voiceRecognitionIsOffIn"),
      ...(onOpenSettings
        ? { action: { label: msg("meetings.detailPage.settings"), onClick: onOpenSettings } }
        : {}),
    });
  }, [msg, voiceRecognition, onOpenSettings]);
  const offerMyVoice = useCallback(
    (me: RecordingPerson) => {
      // Naming yourself is when remembering your voice makes sense.
      toast.success(msg("meetings.detailPage.namedYou"), {
        // Long enough to read and decide; the speaker menu offers it later too.
        duration: 10_000,
        description: msg("meetings.detailPage.rememberYourVoiceAndLater"),
        action: {
          label: msg("meetings.detailPage.rememberMyVoice"),
          onClick: () =>
            void rememberVoice(me.id, "self").then(
              () => toast.success(msg("meetings.detailPage.yourVoiceWillBeRemembered")),
              (error: unknown) =>
                toast.error(msg("meetings.detailPage.couldnTRememberYourVoice"), {
                  description: errorText(error),
                }),
            ),
        },
      });
    },
    [msg, rememberVoice],
  );
  // A name teaches nothing until the person's voice may be remembered, so
  // say so once per person, the first time they're named here. Another
  // member decides for themselves, so naming them offers nothing.
  const offerToRemember = useCallback(
    (personId: string) => {
      const person =
        latestPeople.current.find((candidate) => candidate.id === personId) ??
        createdPeople.current.get(personId);
      if (!person || person.voice || offeredVoices.current.has(person.id)) return;
      const self = Boolean(viewerSubjectId) && person.memberSubjectId === viewerSubjectId;
      if (person.memberSubjectId && !self) return;
      offeredVoices.current.add(person.id);
      if (self) {
        offerMyVoice(person);
        return;
      }
      toast.success(
        msg("meetings.detailPage.namedDisplayname", { displayName: person.displayName }),
        {
          duration: 10_000,
          description: msg("meetings.detailPage.rememberTheirVoiceAndLater"),
          action: {
            label: msg("meetings.detailPage.rememberVoice"),
            onClick: () => setRememberingVoice(person),
          },
        },
      );
    },
    [msg, viewerSubjectId, offerMyVoice],
  );
  const actions: TranscriptActions = useMemo(
    () => ({
      nameSpeaker: async (label, name) => {
        await nameSpeaker(label, name);
        if (!name) return;
        if (!voiceRecognition) tellNotRemembered();
        else if ("personId" in name) offerToRemember(name.personId);
      },
      viewerSubjectId,
      nameSelf: async (label: string) => {
        const me =
          peopleList.find((person) => person.memberSubjectId === viewerSubjectId) ??
          (await createPerson({
            displayName: viewerName ?? msg("meetings.detailPage.me"),
            memberSubjectId: viewerSubjectId,
          }));
        await nameSpeaker(label, { personId: me.id });
        if (!voiceRecognition) {
          tellNotRemembered();
        } else if (!me.voice) {
          offeredVoices.current.add(me.id);
          offerMyVoice(me);
        }
      },
      rejectSuggestion: async (label: string) => {
        const suggested = speakerIsSuggested(label, transcriptSpeakers);
        await rejectSuggestion(label);
        const personId = suggested?.personId;
        toast.success(
          suggested
            ? msg("meetings.detailPage.suggestionDismissed")
            : msg("meetings.detailPage.leftUnnamed"),
          suggested && personId
            ? {
                description: msg("meetings.detailPage.thisSpeakerIsUnnamedAgain"),
                // A mis-tap on "Not them" is easy; naming them puts it right.
                action: {
                  label: msg("meetings.detailPage.undo"),
                  onClick: () =>
                    void nameSpeaker(label, { personId }).catch((error: unknown) =>
                      toast.error(msg("meetings.detailPage.couldnTNameThisSpeaker"), {
                        description: errorText(error),
                      }),
                    ),
                },
              }
            : undefined,
        );
      },
      moveSegment: transcript.moveSegment,
      editSegment: transcript.editSegment,
      createPerson: async (displayName: string) => {
        const person = await createPerson({ displayName });
        createdPeople.current.set(person.id, person);
        return person;
      },
      voices: voiceRecognition
        ? {
            viewerSubjectId,
            remember: (person) => {
              if (person.memberSubjectId !== viewerSubjectId) {
                setRememberingVoice(person);
                return;
              }
              void rememberVoice(person.id, "self").then(
                () => toast.success(msg("meetings.detailPage.yourVoiceWillBeRemembered")),
                (error: unknown) =>
                  toast.error(msg("meetings.detailPage.couldnTRememberYourVoice"), {
                    description: errorText(error),
                  }),
              );
            },
            forget: async (person) => {
              await forgetVoice(person.id);
              // Forgetting also removes the names it suggested in this meeting.
              await refreshTranscript();
              toast.success(
                person.memberSubjectId === viewerSubjectId
                  ? msg("meetings.detailPage.yourVoiceIsForgotten")
                  : msg("meetings.detailPage.displaynameSVoiceIsForgotten", {
                      displayName: person.displayName,
                    }),
              );
            },
          }
        : null,
    }),
    [
      msg,
      nameSpeaker,
      rejectSuggestion,
      transcriptSpeakers,
      transcript.moveSegment,
      transcript.editSegment,
      createPerson,
      voiceRecognition,
      viewerSubjectId,
      viewerName,
      peopleList,
      tellNotRemembered,
      offerMyVoice,
      offerToRemember,
      rememberVoice,
      forgetVoice,
      refreshTranscript,
    ],
  );

  if (!recording) {
    return (
      <DetailPage back={{ label: msg("meetings.detailPage.meetings"), onClick: onBack }}>
        {meeting.error ? (
          isNotFound(meeting.error) ? (
            <EmptyState
              variant="page"
              icon={<AudioLinesIcon />}
              title={msg("meetings.detailPage.thisMeetingDoesnTExist")}
              description={msg("meetings.detailPage.itMayHaveBeenDeleted")}
              action={
                <Button type="button" variant="outline" onClick={onBack}>
                  {msg("meetings.detailPage.backToMeetings")}
                </Button>
              }
              className="pt-12"
            />
          ) : (
            <ErrorMessage
              align="center"
              title={msg("meetings.detailPage.couldnTLoadThisMeeting")}
              details={[{ label: msg("meetings.detailPage.error"), value: meeting.error.message }]}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void meeting.refresh()}
                >
                  {msg("meetings.detailPage.tryAgain")}
                </Button>
              }
            >
              {msg("meetings.detailPage.checkYourConnectionThenTry")}
            </ErrorMessage>
          )
        ) : (
          <div aria-busy="true" className="grid gap-6">
            <div className="space-y-2">
              <Skeleton className="h-7 w-72" />
              <Skeleton className="h-4 w-96 max-w-full" />
            </div>
            <Skeleton className="h-12 w-full rounded-[14px]" />
            <div className="space-y-3">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
            </div>
            <span className="sr-only" role="status">
              {msg("meetings.detailPage.loadingMeeting")}
            </span>
          </div>
        )}
      </DetailPage>
    );
  }

  const owner = recording.ownerSubjectId === viewerSubjectId;
  // Shared with this workspace from its owner's Personal workspace: read only.
  const readOnly = !owner && recording.workspaceId !== workspaceId;
  const share =
    owner && recording.purpose === "meeting"
      ? meetingShareTargets(recording, reachWorkspaces, msg("meetings.detailPage.workspace"))
      : null;
  // Opened from another workspace, its own Only me meeting can be shared only
  // by naming where, on a server that knows sharing with a team.
  const shareable =
    share !== null &&
    (reachWorkspaces === undefined
      ? !recording.sourceWorkspace
      : (recording.sharedWorkspaceId !== undefined || !recording.sourceWorkspace) &&
        // Kept while it is shared anywhere, so Only me stays one choice away.
        (share.targets.length > 0 || recording.visibility !== "private"));
  const changeSharing = async (target: MeetingShareTarget | null) => {
    const failure = msg("meetings.detailPage.couldnTChangeWhoCan");
    try {
      // Decided as agents decide it, so both send the same request.
      const decision = meetingSharingDecision({
        target: target?.id ?? null,
        meeting: recording,
        viewingWorkspaceId: workspaceId,
        workspaces: reachWorkspaces,
      });
      if (!decision.ok) {
        toast.error(failure);
        return;
      }
      if (target === null) {
        await meeting.update(decision.request);
        toast.success(msg("meetings.detailPage.onlyYouCanSeeThis"));
        return;
      }
      // Shared with another workspace, it shows there, and no longer here.
      if (decision.leavesHere) {
        await client.updateRecording(workspaceId, recording.id, decision.request);
        toast.success(msg("meetings.detailPage.sharedWithWorkspace", { workspace: target.name }));
        onBack();
        return;
      }
      await meeting.update(decision.request);
      toast.success(msg("meetings.detailPage.sharedWithWorkspace", { workspace: target.name }));
    } catch (error) {
      toast.error(failure, { description: errorText(error) });
    }
  };
  // The owner's own Only me meeting, on a server that keeps where it works.
  const reachable =
    owner &&
    recording.visibility === "private" &&
    recording.purpose === "meeting" &&
    recording.reachWorkspaceIds !== undefined &&
    reachWorkspaces !== undefined;
  // The person recording, as the transcript will name their microphone.
  const ownerName =
    peopleList.find((person) => person.memberSubjectId === recording.ownerSubjectId)?.displayName ??
    (owner ? (viewerName ?? null) : null);
  const phase = meetingPhase(recording);
  // Only while the server still waits for audio: this device may know more.
  const here =
    recording.state === "capturing" ? meetingHereStatus(recorder, recording.id, online) : null;
  const capturingHere = here === "recording" || here === "paused";
  // Recording on this device: one page with the bar, the notepad and the live
  // preview. Once it stops (and everywhere else), Summary · Transcript · Notepad,
  // with this recorder's live text in Transcript until the transcript is ready.
  const tabbed = !capturingHere;
  // Asking needs something said to ask about.
  const askable = Boolean(onAsk) && notesTranscript === "ready";
  const segments = transcript.segments;
  const speakerLabels = [...slots.keys()];
  const activeSegment = sources.length > 0 ? activeSegmentIndex(segments, position) : null;
  const showTranscript = Boolean(transcriptVersionId);
  const shownVersionNumber = version?.state === "complete" ? version.versionNumber : 0;
  const rerunPending = meeting.versions.some(
    (entry) =>
      entry.versionNumber > shownVersionNumber &&
      (entry.state === "queued" || entry.state === "processing"),
  );
  // Imported as text: there never was audio, so nothing plays, nothing says
  // it is gone, and it can't be transcribed again.
  const imported = recordingTranscriptImported(recording.transcript);
  // Gone once retention deleted it, or when none was ever uploaded. Uploaded
  // audio without a playable copy yet (while it's transcribed, or after a
  // failure before that step) can still be transcribed again.
  const audioGone =
    !imported &&
    (recording.audioDeletedAt !== null ||
      (recording.state !== "capturing" &&
        !recording.tracks.some((track) => track.playable || track.chunkCount > 0)));
  // Deleted audio is never coming back, so Transcribe again isn't offered at all.
  const audioDeleted = recording.audioDeletedAt !== null;
  // A meeting transcript still being made can be replaced, for example by a
  // faster model, by the meeting's owner or whoever asked for it. A dictation
  // is charged piece by piece as it is made, so it is never replaced.
  const anyPending = meeting.versions.some(
    (entry) => entry.state === "queued" || entry.state === "processing",
  );
  const mayReplacePending =
    recording.purpose === "dictation"
      ? !anyPending
      : owner ||
        meeting.versions.every(
          (entry) =>
            (entry.state !== "queued" && entry.state !== "processing") ||
            entry.requestedBySubjectId === viewerSubjectId,
        );
  const canRerun =
    !readOnly &&
    !imported &&
    recording.state !== "capturing" &&
    !audioGone &&
    !meetingNeverArrived(meetingPhase(recording)) &&
    mayReplacePending;
  // Pending before any transcript is done, it is the first one, not "again".
  const firstPending = rerunPending && shownVersionNumber === 0;
  const unnamedCount = speakerLabels.filter(
    (label) => !speakerIsNamed(label, transcript.speakers),
  ).length;
  const suggestedCount = speakerLabels.filter((label) =>
    speakerIsSuggested(label, transcript.speakers),
  ).length;
  // Speakers that still need someone to say who they are: unnamed, or a
  // name suggested from a voice that nobody has confirmed yet.
  const reviewLabels = speakerLabels.filter(
    (label) =>
      !speakerIsNamed(label, transcript.speakers) ||
      Boolean(speakerIsSuggested(label, transcript.speakers)),
  );

  const speakerButtons = (variant: "list" | "chips", labels: readonly string[] = speakerLabels) =>
    labels.map((label) => {
      const name = speakerDisplayName(label, transcript.speakers, recording.tracks, msg);
      const suggested = speakerIsSuggested(label, transcript.speakers);
      const unnamed = !speakerIsNamed(label, transcript.speakers);
      const menuLabel = suggested
        ? msg("meetings.detailPage.nameSuggestedFromTheirVoice", { name: name })
        : unnamed
          ? msg("meetings.detailPage.nameNameThisSpeaker", { name: name })
          : msg("meetings.detailPage.nameChangeWhoThisIs", { name: name });
      if (readOnly) {
        return (
          <li
            key={label}
            className={cn(
              "flex min-w-0 items-center gap-2 text-sm leading-5 text-og-fg",
              variant === "list" ? "py-1" : "rounded-full border border-og-border px-3 py-1",
            )}
          >
            <SpeakerDot slot={slots.get(label)} />
            <span className="min-w-0 truncate">{name}</span>
          </li>
        );
      }
      return (
        <li key={label} className="min-w-0">
          <SpeakerNameMenu
            label={label}
            displayName={name}
            speakers={transcript.speakers}
            people={people.people}
            actions={actions}
            onAddNew={setNamingFromAside}
            align={variant === "list" ? "end" : "start"}
          >
            {variant === "list" ? (
              <button
                type="button"
                aria-label={menuLabel}
                className="-mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 items-center gap-2 rounded-[6px] px-1.5 py-1 text-left text-sm leading-5 text-og-fg transition-colors duration-[120ms] hover:bg-og-hover data-[state=open]:bg-og-hover pointer-coarse:min-h-11"
              >
                <SpeakerDot slot={slots.get(label)} />
                <span className="grid min-w-0 flex-1">
                  <span className="truncate">{name}</span>
                  {suggested ? (
                    <span className="truncate text-xs leading-4 text-og-fg-muted">
                      {msg("meetings.detailPage.suggestedFromTheirVoice")}
                    </span>
                  ) : null}
                </span>
                <PencilIcon aria-hidden="true" className="size-3.5 shrink-0 text-og-fg-subtle" />
              </button>
            ) : (
              <button
                type="button"
                aria-label={menuLabel}
                className={cn(
                  "flex max-w-52 min-w-0 items-center gap-2 rounded-full border border-og-border bg-og-surface-1 px-3 py-1 text-sm leading-5 text-og-fg transition-colors duration-[120ms] hover:bg-og-hover data-[state=open]:bg-og-hover pointer-coarse:min-h-11",
                  (suggested || unnamed) && "border-dashed border-og-border-strong",
                )}
              >
                <SpeakerDot slot={slots.get(label)} />
                <span className="min-w-0 truncate">
                  {name}
                  {suggested ? "?" : ""}
                </span>
                <PencilIcon aria-hidden="true" className="size-3 shrink-0 text-og-fg-subtle" />
              </button>
            )}
          </SpeakerNameMenu>
          {suggested && variant === "list" ? (
            <div className="mt-1 flex flex-wrap gap-1.5 pl-4">
              <Button
                type="button"
                size="xs"
                className="pointer-coarse:h-11"
                variant="outline"
                aria-label={msg("meetings.detailPage.yesItSName", { name: name })}
                onClick={() =>
                  void actions
                    .nameSpeaker(label, { personId: suggested.personId! })
                    .catch((error: unknown) =>
                      toast.error(msg("meetings.detailPage.couldnTConfirmThisName"), {
                        description: errorText(error),
                      }),
                    )
                }
              >
                <CheckIcon aria-hidden="true" />
                {msg("meetings.detailPage.confirm")}
              </Button>
              <Button
                type="button"
                size="xs"
                className="pointer-coarse:h-11"
                variant="ghost"
                aria-label={msg("meetings.detailPage.notName", { name: name })}
                onClick={() =>
                  void actions.rejectSuggestion(label).catch((error: unknown) =>
                    toast.error(msg("meetings.detailPage.couldnTTurnDownThis"), {
                      description: errorText(error),
                    }),
                  )
                }
              >
                {msg("meetings.detailPage.notThem")}
              </Button>
            </div>
          ) : null}
        </li>
      );
    });
  const reviewLine =
    reviewLabels.length === 0
      ? null
      : unnamedCount > 0 && suggestedCount > 0
        ? suggestedCount === 1
          ? msg("meetings.detailPage.whoSpokeSpeakersToNameOneName", {
              count: unnamedCount,
              suggestedCount: suggestedCount,
            })
          : msg("meetings.detailPage.whoSpokeSpeakersToNameNames", {
              count: unnamedCount,
              suggestedCount: suggestedCount,
            })
        : unnamedCount > 0
          ? msg("meetings.detailPage.whoSpokeSpeakersHaveNoName", { count: unnamedCount })
          : msg("meetings.detailPage.whoSpokeNamesWereSuggested", { count: suggestedCount });

  const update = async (
    request: Parameters<typeof meeting.update>[0],
    failure: string,
  ): Promise<void> => {
    try {
      await meeting.update(request);
    } catch (error) {
      toast.error(failure, { description: errorText(error) });
      throw error;
    }
  };

  const shownTitle = meetingTitle(recording, msg);
  const header = (
    <DetailPageHeader
      title={shownTitle}
      tabs={
        !tabbed ? undefined : tab === null ? (
          <Skeleton className="h-9 w-64 rounded-[10px]" />
        ) : (
          <SegmentedControl
            aria-label={msg("meetings.detailPage.show")}
            value={tab}
            onValueChange={setChosenTab}
            options={[
              {
                value: "summary",
                label:
                  notesComing && notesTranscript === "ready" && !notes.notes?.body.trim() ? (
                    // The notes chat is writing them: the tab says so from any tab.
                    <span className="inline-flex items-center gap-1.5">
                      {msg("meetings.detailPage.summary")}
                      <LoaderCircleIcon
                        aria-label={msg("meetings.notes.writing")}
                        className="size-3.5 animate-og-tw-spin text-og-fg-muted motion-reduce:animate-none"
                      />
                    </span>
                  ) : (
                    msg("meetings.detailPage.summary")
                  ),
              },
              { value: "transcript", label: msg("meetings.detailPage.transcript") },
              { value: "notepad", label: msg("meetings.notes.notepad") },
            ]}
          />
        )
      }
      meta={
        <DetailMeta>
          {formatAbsoluteTime(recording.startedAt, { text: msg })}
          {recording.durationMilliseconds > 0
            ? formatDuration(recording.durationMilliseconds, msg)
            : null}
          {speakerLabels.length > 0
            ? msg("meetings.detailPage.countSpeakers", { count: speakerLabels.length })
            : null}
          {!owner && recording.visibility === "workspace"
            ? msg("meetings.detailPage.sharedWithTheWorkspace")
            : null}
          {recording.sourceWorkspace && recording.visibility === "private"
            ? msg("meetings.detailPage.onlyMeRecordedIn", {
                workspace: recording.sourceWorkspace.name,
              })
            : null}
        </DetailMeta>
      }
      actions={
        <>
          {shareable && share ? (
            <ShareMenu
              targets={share.targets}
              current={share.current}
              stored={recording.visibility !== "private"}
              onChange={(target) => void changeSharing(target)}
            />
          ) : null}
          {readOnly ? null : (
            <MoreMenu label={msg("meetings.detailPage.moreActionsForTitle", { title: shownTitle })}>
              <DropdownMenuItem onSelect={() => setRenaming(true)}>
                <PencilIcon aria-hidden="true" />
                {msg("meetings.detailPage.rename")}
              </DropdownMenuItem>
              {reachable ? (
                <DropdownMenuItem onSelect={() => setChoosingReach(true)}>
                  <LayersIcon aria-hidden="true" />
                  {msg("meetings.detailPage.availableInMenu")}
                </DropdownMenuItem>
              ) : null}
              {recording.state !== "capturing" && !imported && !audioDeleted ? (
                <DropdownMenuItem disabled={!canRerun} onSelect={() => setRerunning(true)}>
                  <RefreshCwIcon aria-hidden="true" />
                  {rerunPending && !firstPending && !canRerun
                    ? msg("meetings.detailPage.transcribingAgain")
                    : msg("meetings.detailPage.transcribeAgain")}
                </DropdownMenuItem>
              ) : null}
              {addsImages ? (
                <DropdownMenuItem onSelect={imagePicker.open}>
                  <ImagePlusIcon aria-hidden="true" />
                  {msg("meetings.images.addImage")}
                </DropdownMenuItem>
              ) : null}
              {owner ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                    <Trash2Icon aria-hidden="true" />
                    {msg("meetings.detailPage.deleteMeeting")}
                  </DropdownMenuItem>
                </>
              ) : null}
            </MoreMenu>
          )}
        </>
      }
    />
  );

  const hostDetails = details?.(recording) ?? [];
  const aside =
    showTranscript || meeting.versions.length > 0 || hostDetails.length > 0 ? (
      <DetailAside label={msg("meetings.detailPage.aboutThisTranscript")}>
        {hostDetails.map((detail) => (
          <DetailAsideItem key={detail.id} label={detail.label}>
            {detail.content}
          </DetailAsideItem>
        ))}
        {images.images.length > 0 || imageAdder.pending.length > 0 ? (
          <DetailAsideItem label={msg("meetings.images.images")}>
            <MeetingImageGrid
              images={images.images}
              pending={imageAdder.pending}
              onSeek={sources.length > 0 ? (ms) => player.current?.playFrom(ms) : null}
              paged={tab !== "transcript"}
              onDelete={addsImages ? deleteImage : null}
              action={
                addsImages ? (
                  <AddMeetingImageButton adder={imageAdder} position={imagePosition} />
                ) : null
              }
            />
          </DetailAsideItem>
        ) : null}
        {speakerLabels.length > 0 ? (
          <DetailAsideItem label={msg("meetings.detailPage.speakers")}>
            <div className="grid w-full min-w-0 gap-1">
              <ul className="grid w-full min-w-0 gap-1">{speakerButtons("list")}</ul>
              {canRerun && !rerunPending ? (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  onClick={() => setRerunning(true)}
                  className="h-auto w-fit px-0 text-og-fg-muted pointer-coarse:h-11"
                >
                  {msg("meetings.detailPage.wrongNumberOfSpeakers")}
                </Button>
              ) : null}
            </div>
          </DetailAsideItem>
        ) : null}
        {meeting.versions.length > 0 ? (
          <DetailAsideItem label={msg("meetings.detailPage.transcript")}>
            <div className="grid w-full min-w-0 gap-2">
              {meeting.versions.length > 1 && !readOnly ? (
                <NativeSelect
                  options={meeting.versions.map((entry) => ({
                    value: entry.id,
                    label: versionLine(entry, modelName, msg),
                    disabled: entry.state !== "complete",
                  }))}
                  value={transcriptVersionId ?? meeting.versions[0]!.id}
                  onValueChange={(versionId) =>
                    void meeting.setCurrentVersion(versionId).catch((error: unknown) =>
                      toast.error(msg("meetings.detailPage.couldnTSwitchVersions"), {
                        description: errorText(error),
                      }),
                    )
                  }
                  size="sm"
                />
              ) : (
                <span className="text-sm leading-5 text-og-fg">
                  {versionLine(
                    meeting.versions.find((entry) => entry.id === transcriptVersionId) ??
                      meeting.versions[0]!,
                    modelName,
                    msg,
                  )}
                </span>
              )}
              {phase.kind === "failed" ||
              firstPending ||
              readOnly ||
              imported ||
              audioDeleted ? null : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setRerunning(true)}
                  disabled={!canRerun || rerunPending}
                  className="w-fit rounded-[10px] pointer-coarse:h-11"
                >
                  {rerunPending ? SPINNER : <RefreshCwIcon aria-hidden="true" />}
                  {rerunPending
                    ? msg("meetings.detailPage.transcribingAgain")
                    : msg("meetings.detailPage.transcribeAgain")}
                </Button>
              )}
            </div>
          </DetailAsideItem>
        ) : null}
      </DetailAside>
    ) : undefined;

  // What the Transcript shows: who still needs a name, then the transcript,
  // or why there isn't one yet.
  const transcriptBody = (
    <>
      {showTranscript && reviewLabels.length > 0 && !readOnly ? (
        // Beside the speakers card, the speakers still to review sit at
        // the top of the transcript, where the reader starts. Only the outer
        // wrapper hides, so no display class competes with the container query.
        <div className="mb-5 @max-[620px]/detail:hidden">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm leading-5 text-og-fg-muted">{reviewLine}</p>
            <ul
              aria-label={msg("meetings.detailPage.speakersToReview")}
              className="flex flex-wrap gap-2"
            >
              {speakerButtons("chips", reviewLabels)}
            </ul>
          </div>
        </div>
      ) : null}
      {showTranscript && speakerLabels.length > 0 ? (
        // Only while the speakers card sits below the transcript. The
        // wrapper carries no display class, so the container query wins.
        <div className="mb-5 @[620px]/detail:hidden">
          <div className="grid gap-2">
            <ul aria-label={msg("meetings.detailPage.speakers")} className="flex flex-wrap gap-2">
              {speakerButtons("chips")}
            </ul>
            {reviewLine && !readOnly ? (
              <p className="text-xs leading-4.5 text-og-fg-muted">
                {msg("meetings.detailPage.reviewlineTapADashedName", {
                  reviewLine: reviewLine,
                })}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {!showTranscript && (previewing || recordingHere) ? (
        <div className="grid gap-3">
          <p className="text-sm leading-5 text-og-fg-muted">
            <span className="mr-2 inline-flex rounded-full border border-og-border px-1.5 text-xs leading-4 font-medium text-og-fg-label">
              {msg("meetings.detailPage.preview")}
            </span>
            {recording.state === "capturing" && here !== "transcribing"
              ? msg("meetings.detailPage.whatSSaidSoFar")
              : msg("meetings.detailPage.whatWasSaidAsIt")}
          </p>
          {recordingHere && recorder?.live ? (
            <LiveTranscript
              heading={false}
              lines={recorderLiveLines(recorder)}
              partials={recorder.live.map((track) => ({
                trackNumber: track.trackNumber,
                text: track.partial,
              }))}
              tracks={recorder.tracks}
              speakerName={(trackNumber) => liveSpeakerName(recorder, trackNumber, msg, ownerName)}
              status={liveStatus(recorder.live, msg)}
              empty={msg("meetings.detailPage.listeningWhatSSaidShows")}
            />
          ) : (
            <LiveTranscript
              heading={false}
              lines={savedLive.segments}
              tracks={recording.tracks}
              speakerName={(trackNumber) => {
                const source = defaultSpeakerName(`track-${trackNumber}`, recording.tracks, msg);
                return (
                  ownerLiveLaneName(recording.tracks, trackNumber, ownerName ?? source, msg) ??
                  source
                );
              }}
              status={
                savedLive.error
                  ? { text: msg("meetings.detailPage.canTLoadThePreview"), tone: "waiting" }
                  : null
              }
              empty={
                recording.state === "capturing"
                  ? msg("meetings.detailPage.nothingSaidYetTextShows")
                  : msg("meetings.detailPage.noLiveTextWasSaved")
              }
            />
          )}
        </div>
      ) : !showTranscript ? (
        <p className="text-sm leading-5 text-og-fg-muted">
          {phase.kind === "failed"
            ? msg("meetings.detailPage.noTranscriptYet")
            : phase.kind === "no_transcript"
              ? msg("meetings.detailPage.thisMeetingHasnTBeen")
              : msg("meetings.detailPage.theTranscriptShowsHereWhen")}
        </p>
      ) : transcript.loading && segments.length === 0 ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      ) : transcript.error && segments.length === 0 ? (
        <ErrorMessage
          title={msg("meetings.detailPage.couldnTLoadTheTranscript")}
          details={[{ label: msg("meetings.detailPage.error"), value: transcript.error.message }]}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void transcript.refresh()}
            >
              {msg("meetings.detailPage.tryAgain")}
            </Button>
          }
        >
          {msg("meetings.detailPage.checkYourConnectionThenTry")}
        </ErrorMessage>
      ) : segments.length === 0 ? (
        <div className="grid justify-items-start gap-3">
          <p className="text-sm leading-5 text-og-fg-muted">
            {msg("meetings.detailPage.noSpeechWasFoundIn")}
          </p>
          {owner ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setDeleting(true)}>
              <Trash2Icon aria-hidden="true" />
              {msg("meetings.detailPage.deleteMeeting")}
            </Button>
          ) : null}
        </div>
      ) : (
        <MeetingTranscript
          segments={segments}
          speakers={transcript.speakers}
          tracks={recording.tracks}
          durationMilliseconds={recording.durationMilliseconds}
          people={people.people}
          activeSegment={activeSegment}
          actions={actions}
          readOnly={readOnly}
          onSeek={sources.length > 0 ? (ms) => player.current?.playFrom(ms) : null}
          images={images.images}
          pendingImages={imageAdder.pending}
          onDeleteImage={addsImages ? deleteImage : undefined}
        />
      )}
    </>
  );

  return (
    <LightboxProvider>
      <DetailPage back={{ label: msg("meetings.detailPage.meetings"), onClick: onBack }}>
        {header}
        {imagePicker.input}
        {screenPicker?.dialog}
        <div className="mt-6 grid gap-4 empty:hidden">
          <PhaseNotice
            recording={recording}
            recorder={recorder}
            here={here}
            recordingElsewhere={previewing && !recordingHere}
            modelOf={modelOf}
            fixes={fixes}
            onRetry={readOnly || audioDeleted ? undefined : () => setRerunning(true)}
            onAddImage={addsImages ? (screenPicker?.open ?? imagePicker.open) : undefined}
          />
          {phase.kind === "ready" ? (
            <RerunNotice
              versions={meeting.versions}
              shownVersionNumber={phase.version.versionNumber}
              modelName={modelName}
              modelOf={modelOf}
              fixes={fixes}
              onRetry={readOnly || audioDeleted ? undefined : () => setRerunning(true)}
            />
          ) : null}
          {audioGone ? (
            <Notice tone="muted">
              {recording.audioDeletedAt
                ? msg("meetings.detailPage.theAudioWasDeletedOn", {
                    formatAbsoluteTime: formatAbsoluteTime(recording.audioDeletedAt, { text: msg }),
                  })
                : msg("meetings.detailPage.theAudioForThisMeeting")}
            </Notice>
          ) : null}
        </div>
        {sources.length > 0 && !recording.audioDeletedAt ? (
          // A direct child of the page, so it stays in view through the whole transcript.
          <div ref={setPlayerBar} className="sticky top-0 z-10 -mx-1 mt-4 bg-og-bg px-1 pt-2 pb-2">
            {playerPinned ? <StickyBarEdge edge="top" /> : null}
            <MeetingPlayer
              ref={player}
              sources={sources}
              durationMilliseconds={recording.durationMilliseconds}
              onTime={setPosition}
              onSourceError={reload}
              markers={imageMarkers}
            />
          </div>
        ) : null}
        <DetailPageBody aside={aside}>
          {tabbed ? (
            // One column under the tabs; Ask keeps its draft across Summary and
            // Transcript. The Summary stays mounted while hidden, so an edit in
            // progress survives a look at the transcript.
            <div className="flex min-w-0 flex-col">
              {tab === null ? (
                <DetailSection>
                  <div aria-busy="true" className="grid gap-3">
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-4 w-full" />
                    <Skeleton className="h-4 w-1/2" />
                  </div>
                </DetailSection>
              ) : (
                <>
                  <div hidden={tab !== "summary"} data-meeting-tab="summary">
                    <DetailSection className={askable ? "pb-2" : undefined}>
                      <MeetingSummary
                        notes={notes}
                        // The chat that wrote the notes stays its owner's.
                        onOpenChat={readOnly ? undefined : onOpenChat}
                        mentions={mentions}
                        readOnly={readOnly}
                        transcript={notesTranscript}
                        transcriptReadyAt={transcriptReadyAt}
                      />
                    </DetailSection>
                  </div>
                  {tab === "transcript" ? (
                    <DetailSection key="transcript" className={askable ? "pb-2" : undefined}>
                      {transcriptBody}
                    </DetailSection>
                  ) : tab === "notepad" ? (
                    <DetailSection key="notepad">
                      <MeetingNotepad notes={notes} readOnly={readOnly} />
                    </DetailSection>
                  ) : null}
                </>
              )}
              {askable && onAsk && tab !== "notepad" ? (
                <MeetingAsk
                  onAsk={(question) => onAsk(recording.id, question)}
                  request={askRequest}
                  onRequestTaken={() => setAskRequest(null)}
                />
              ) : null}
            </div>
          ) : (
            // Recording here: the notepad first, then the live preview, as one page.
            <>
              <MeetingNotesSection
                notes={notes}
                capturing={recording.state === "capturing"}
                onOpenChat={onOpenChat}
                mentions={mentions}
              />
              {images.images.length > 0 || imageAdder.pending.length > 0 ? (
                <DetailSection title={msg("meetings.images.images")}>
                  <MeetingImageGrid
                    images={images.images}
                    pending={imageAdder.pending}
                    onSeek={null}
                    columns={4}
                    onDelete={addsImages ? deleteImage : null}
                  />
                </DetailSection>
              ) : null}
              <DetailSection title={msg("meetings.detailPage.transcript")}>
                {transcriptBody}
              </DetailSection>
            </>
          )}
        </DetailPageBody>
        <RenameDialog
          open={renaming}
          title={shownTitle}
          onClose={() => setRenaming(false)}
          onRename={async (title) =>
            await update({ title }, msg("meetings.detailPage.couldnTRenameThisMeeting2"))
          }
        />
        {reachable ? (
          <MeetingReachDialog
            open={choosingReach}
            recording={recording}
            hereId={workspaceId}
            workspaces={reachWorkspaces ?? []}
            organizationName={organizationName ?? msg("meetings.detailPage.thisOrganization")}
            onClose={() => setChoosingReach(false)}
            onSave={async (reachWorkspaceIds, leavesHere) => {
              if (!leavesHere) {
                await meeting.update({ reachWorkspaceIds });
                return;
              }
              // It no longer works here: save without reading it back, then leave.
              await client.updateRecording(workspaceId, recording.id, { reachWorkspaceIds });
              toast.success(msg("meetings.detailPage.itNoLongerShowsHere"));
              onBack();
            }}
          />
        ) : null}
        <TranscribeAgainDialog
          open={rerunning}
          recording={recording}
          models={models.models}
          defaultModel={models.defaultModel}
          replacesPending={rerunPending}
          onClose={() => setRerunning(false)}
          onRun={async (options) => {
            await meeting.rerun(options);
            toast.success(msg("meetings.detailPage.transcribingAgain2"), {
              description: msg("meetings.detailPage.theNewVersionReplacesThis"),
            });
          }}
        />
        <NewSpeakerNameDialog
          label={namingFromAside}
          displayName={
            namingFromAside
              ? speakerDisplayName(namingFromAside, transcript.speakers, recording.tracks, msg)
              : ""
          }
          actions={actions}
          onClose={() => setNamingFromAside(null)}
        />
        <ConfirmDialog
          open={rememberingVoice !== null}
          onOpenChange={(open) => {
            if (!open) setRememberingVoice(null);
          }}
          destructive={false}
          title={msg("meetings.detailPage.rememberValueSVoice", {
            value: rememberingVoice?.displayName ?? msg("meetings.detailPage.their"),
          })}
          description={msg("meetings.detailPage.onlyDoThisIfValue", {
            value: rememberingVoice?.displayName ?? msg("meetings.detailPage.they"),
          })}
          confirmLabel={msg("meetings.detailPage.theyAgreedRemember")}
          pendingLabel={msg("meetings.detailPage.saving")}
          onConfirm={async () => {
            const person = rememberingVoice;
            if (!person) return;
            try {
              await rememberVoice(person.id, "attested");
              toast.success(
                msg("meetings.detailPage.displaynameSVoiceWillBe", {
                  displayName: person.displayName,
                }),
              );
            } catch (error) {
              toast.error(msg("meetings.detailPage.couldnTRememberThisVoice"), {
                description: errorText(error),
              });
              return false;
            }
          }}
        />
        <DeleteMeetingDialog
          recording={deleting ? { id: recording.id, title: shownTitle } : null}
          onClose={() => setDeleting(false)}
          onDelete={async () => await meeting.remove()}
          onDeleted={onBack}
        />
      </DetailPage>
    </LightboxProvider>
  );
}
