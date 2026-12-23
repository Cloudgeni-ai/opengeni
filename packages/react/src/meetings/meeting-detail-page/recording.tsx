import {
  type Recording,
  type RecordingImage,
  type RecordingNote,
  type RecordingPerson,
  type RecordingTranscriptVersion,
  meetingSharingDecision,
  recordingTranscriptImported,
} from "@opengeni/contracts";
import {
  AudioLinesIcon,
  CheckIcon,
  ImagePlusIcon,
  LayersIcon,
  LoaderCircleIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ReachWorkspace } from "../../app/components/workspace-reach";
import { useUiEventTarget } from "../../app/lib/ui-events";
import { cn } from "../../app/lib/utils";
import { useOpenGeniText } from "../../messages/runtime";
import {
  type RecordingsClientOverride,
  activeSegmentIndex,
  defaultSpeakerName,
  formatDuration,
  meetingHereStatus,
  meetingNeverArrived,
  meetingPhase,
  meetingTitle,
  ownerLiveLaneName,
  speakerColorSlots,
  speakerDisplayName,
  speakerIsNamed,
  useLiveTranscript,
  useRecording,
  useRecordingImages,
  useRecordingModels,
  useRecordingNotes,
  useRecordingPeople,
  useRecordingsClient,
  useTranscript,
} from "../../recordings";
import { LightboxProvider } from "../../timeline/screenshot-lightbox";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import {
  DetailAside,
  DetailAsideItem,
  DetailMeta,
  DetailPage,
  DetailPageBody,
  DetailPageHeader,
} from "../../ui/detail-page";
import { DetailSection } from "../../ui/detail-sheet";
import { DropdownMenuItem, DropdownMenuSeparator } from "../../ui/dropdown-menu";
import { EmptyState } from "../../ui/empty-state";
import { ErrorMessage } from "../../ui/error-message";
import { Notice } from "../../ui/notice";
import { MoreMenu } from "../../ui/page-actions";
import { formatAbsoluteTime } from "../../ui/relative-time";
import { SegmentedControl } from "../../ui/segmented-control";
import { NativeSelect } from "../../ui/select-menu";
import { Skeleton } from "../../ui/skeleton";
import { DeleteMeetingDialog } from "../delete-meeting-dialog";
import { LiveTranscript, liveStatus } from "../live-transcript";
import { MeetingAsk, type MeetingAskRequest, type MeetingAskResult } from "../meeting-ask";
import {
  AddMeetingImageButton,
  MeetingImageGrid,
  useMeetingImageAdder,
  useMeetingImagePaste,
  useMeetingImagePicker,
} from "../meeting-images";
import { meetingMentionResolver } from "../meeting-mentions";
import {
  MeetingNotepad,
  MeetingNotesSection,
  type MeetingNotesTranscript,
  MeetingSummary,
  meetingNotesComing,
} from "../meeting-notes";
import { useAnnounceMeetingOnScreen } from "../meeting-on-screen";
import { MeetingPlayer, type MeetingPlayerHandle } from "../meeting-player";
import {
  MeetingTranscript,
  NewSpeakerNameDialog,
  SpeakerDot,
  SpeakerNameMenu,
  type TranscriptActions,
  speakerIsSuggested,
} from "../meeting-transcript";
import { useMeetingRecorder } from "../recorder-context";
import { liveSpeakerName, recorderLiveLines, useOnline } from "../recorder-panel";
import { useMeetingScreenPicker } from "../screen-picker";
import { StickyBarColumn, StickyBarEdge } from "../sticky-bar-edge";
import { useShowTranscriptionModels } from "../transcription-model-names";
import {
  MeetingReachDialog,
  type MeetingShareTarget,
  RenameDialog,
  meetingShareTargets,
} from "./dialogs";
import { errorText, isNotFound } from "./errors";
import { type ModelAbout, ShareMenu } from "./share-menu";
import { useTrackSources } from "./track-sources";
import { TranscribeAgainDialog } from "./transcribe-again";
import {
  PhaseNotice,
  RerunNotice,
  SPINNER,
  type TranscriptFixes,
  versionLine,
} from "./transcript-notices";

/** While a meeting records, its images are checked this often, for ones added on another device. */
const IMAGES_CAPTURING_POLL_MS = 15_000;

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

export type MeetingDetailPageProps = {
  workspaceId: string;
  recordingId: string;
  viewerSubjectId: string;
  /** The reader's name, for the people list when they name a speaker as themselves. */
  viewerName?: string;
  /** The workspace recognizes people by voice, so speakers can be suggested and voices remembered. */
  voiceRecognition?: boolean;
  /**
   * Whether the page names transcription models and their providers. False
   * hides them from the people reading it: versions show their date and
   * language, and Transcribe again uses the default model without asking.
   * Default: true.
   */
  showTranscriptionModels?: boolean;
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

export function MeetingDetailPageForRecording({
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
  const showModels = useShowTranscriptionModels();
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
                    label: versionLine(entry, modelName, msg, showModels),
                    disabled: entry.state !== "complete",
                  }))}
                  value={transcriptVersionId ?? meeting.versions[0]!.id}
                  onValueChange={(versionId) =>
                    void meeting.setCurrentVersion(versionId).catch((error: unknown) =>
                      toast.error(msg("meetings.detailPage.couldnTSwitchVersions"), {
                        description: showModels ? errorText(error) : undefined,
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
                    showModels,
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

  const showPlayer = sources.length > 0 && !recording.audioDeletedAt;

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
        {/* The player and all of the page under it, so the player stays in view
            through the whole transcript. */}
        <StickyBarColumn className={showPlayer ? "mt-4" : undefined}>
          {showPlayer ? (
            <div className="sticky top-0 z-10 -mx-1 bg-og-bg px-1 pt-2 pb-2">
              <StickyBarEdge edge="top" />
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
              <StickyBarColumn className="flex flex-col">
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
              </StickyBarColumn>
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
        </StickyBarColumn>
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
