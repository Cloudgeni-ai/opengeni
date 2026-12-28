/**
 * The recorder on the Meetings page. Idle, it is one row: a title, whether to
 * include the other people (other apps' audio in the desktop app, a tab's audio
 * in a browser), and Start recording. Live, the same panel shows the
 * clock, a level meter per track, a button that adds a picture at this
 * moment, Pause and Stop, and where the audio is (on this device, uploading,
 * or waiting for the connection).
 */
import { useOpenGeniText, createOpenGeniText, type OpenGeniText } from "../messages/runtime";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ComponentProps,
} from "react";
import {
  ChevronDownIcon,
  CircleIcon,
  ImagePlusIcon,
  InfoIcon,
  LanguagesIcon,
  LoaderCircleIcon,
  MicIcon,
  NotebookPenIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  SquareIcon,
} from "lucide-react";
import { toast } from "sonner";
import { userErrorText } from "../ui/api-error";

import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuNote,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Checkbox } from "../ui/field";
import { Input } from "../ui/input";
import { Notice } from "../ui/notice";
import { cn } from "../app/lib/utils";

import { formatClock, ownerLiveLaneName, uploadWait } from "../recordings";
import {
  useMeetingRecorderWorkspaceId,
  type MeetingRecorder,
  type MeetingStartRequest,
} from "./recorder-context";
import { canStartRecording } from "./recorder-state";
import { LiveTranscript, liveStatus, type LiveTranscriptLine } from "./live-transcript";
import { DETECT_LANGUAGE, meetingLanguageOptions } from "./meeting-languages";
import { MeetingsOverlayScope } from "./overlay-scope";
import {
  TranscriptionModelNamesProvider,
  useShowTranscriptionModels,
} from "./transcription-model-names";
import {
  MeetingImageStrip,
  useMeetingImageAdder,
  useMeetingImagePaste,
  useMeetingImagePicker,
} from "./meeting-images";
import { ScreenshotShortcutLine } from "./screenshot-shortcut";
import { useMeetingScreenPicker } from "./screen-picker";
import { useRecordingImages, type RecordingsClientOverride } from "../hooks/use-recordings";
import { OpenGeniContext } from "../session-context";

const defaultText = createOpenGeniText();

type RecorderError = NonNullable<MeetingRecorder["error"]>;

/**
 * What went wrong and what to do, in the browser's terms. With
 * `showServerText` false the error's own message, which can name a
 * transcription provider, is never quoted. `kept` when a recording that ended
 * by itself has audio from before that.
 */
export function recorderErrorText(
  error: RecorderError,
  systemAudioKind: MeetingRecorder["systemAudioKind"] = "display",
  msg: OpenGeniText = defaultText,
  showServerText = true,
  kept = false,
): { title: string; body: string } {
  if (systemAudioKind === "desktop" && error.code === "system_audio_unavailable") {
    return desktopSystemAudioErrorText(error.reason, msg);
  }
  switch (error.code) {
    case "microphone_denied":
      return {
        title: msg("meetings.recorderPanel.microphoneBlocked"),
        body:
          systemAudioKind === "desktop"
            ? msg("meetings.recorderPanel.allowThisAppToUse")
            : msg("meetings.recorderPanel.allowMicrophoneAccessForThis"),
      };
    case "microphone_unavailable":
      return {
        title: msg("meetings.recorderPanel.noMicrophoneFound"),
        body: msg("meetings.recorderPanel.connectAMicrophoneOrCheck"),
      };
    case "system_audio_not_shared":
      return {
        title: msg("meetings.recorderPanel.theTabSAudioWasn"),
        body: msg("meetings.recorderPanel.whenYourBrowserAsksWhat"),
      };
    case "system_audio_unavailable":
      return {
        title: msg("meetings.recorderPanel.canTRecordATab"),
        body: msg("meetings.recorderPanel.thisBrowserCanTShare"),
      };
    case "unsupported":
      return {
        title: msg("meetings.recorderPanel.thisBrowserCanTRecord"),
        body: msg("meetings.recorderPanel.useACurrentVersionOf"),
      };
    case "upload_failed":
      return {
        title: msg("meetings.recorderPanel.uploadStopped"),
        body: msg("meetings.recorderPanel.uploadfailurereasonTheRecordingIsSaved", {
          uploadFailureReason: uploadFailureReason(error.message, msg, showServerText),
        }),
      };
    default:
      return {
        title: msg("meetings.recorderPanel.recordingStopped"),
        body:
          kept && error.code === "capture_failed"
            ? msg("meetings.recorderPanel.recordedBeforeIsKept")
            : showServerText
              ? error.message
              : msg("meetings.recorderPanel.startANewRecording"),
      };
  }
}

/** Why the desktop app couldn't record computer audio, and what to do on this computer. */
function desktopSystemAudioErrorText(
  reason: RecorderError["reason"],
  msg: OpenGeniText,
): { title: string; body: string } {
  const title = msg("meetings.recorderPanel.canTRecordComputerAudio");
  switch (reason) {
    case "permission_denied":
      return {
        title: msg("meetings.recorderPanel.computerAudioIsnTAllowed"),
        body: msg("meetings.recorderPanel.allowThisAppToRecordComputerAudio"),
      };
    case "sound_server_unavailable":
      return { title, body: msg("meetings.recorderPanel.noSoundServerIsRunning") };
    case "unavailable":
      return { title, body: msg("meetings.recorderPanel.thisComputerCanTRecordItsOwnAudio") };
    default:
      return { title, body: msg("meetings.recorderPanel.computerAudioDidnTStart") };
  }
}

/** Why the server refused the audio, as a sentence; the server's own words when it's not a known case. */
export function uploadFailureReason(
  message: string,
  msg: OpenGeniText = defaultText,
  showServerText = true,
): string {
  const text = message.trim();
  if (/not.?found|\b404\b/i.test(text)) {
    return msg("meetings.recorderPanel.theMeetingWasDeletedOr");
  }
  if (/forbidden|permission|\b403\b/i.test(text)) {
    return msg("meetings.recorderPanel.youNoLongerHavePermission");
  }
  if (/too large|\b413\b/i.test(text)) return msg("meetings.recorderPanel.aPieceOfTheAudio");
  if (/usage allowance|\b402\b/i.test(text)) {
    return msg("meetings.recorderPanel.theUsageAllowanceIsUsed");
  }
  if (!text || !showServerText) return msg("meetings.recorderPanel.theServerRefusedTheAudio");
  return msg("meetings.recorderPanel.theServerRefusedTheAudio2", {
    value: text.replace(/[.\s]+$/, ""),
  });
}

/** Where the audio is right now, in one short line. */
export function uploadLine(
  recorder: MeetingRecorder,
  online: boolean,
  msg: OpenGeniText = defaultText,
  showServerText = true,
): string | null {
  const upload = recorder.upload;
  const capturing = recorder.state === "recording" || recorder.state === "paused";
  if (upload?.failed)
    return msg("meetings.recorderPanel.uploadFailedMessage", {
      message: showServerText
        ? upload.failed.message
        : uploadFailureReason(upload.failed.message, msg, false),
    });
  if (upload?.finalized) return msg("meetings.recorderPanel.uploaded");
  if (upload?.discarded) return msg("meetings.recorderPanel.nothingWasRecordedSoNo");
  // Offline only when it is; an upload refused while online is kept here and
  // retried, and never blamed on the connection.
  const waiting = uploadWait(upload, online);
  if (waiting === "offline") {
    return capturing
      ? msg("meetings.recorderPanel.notUploadingNoConnectionRecording")
      : msg("meetings.recorderPanel.notUploadingNoConnectionThe");
  }
  if (waiting === "blocked") {
    return capturing
      ? msg("meetings.recorderPanel.cantUploadRightNowRecording")
      : msg("meetings.recorderPanel.cantUploadRightNowThe");
  }
  if (recorder.state === "paused")
    return msg("meetings.recorderPanel.nothingIsRecordedWhilePaused");
  if (capturing) {
    // In a browser, closing the tab ends the recording; an app keeps recording.
    return recorder.systemAudioKind === "desktop"
      ? capturingWhat(recorder, msg)
      : msg("meetings.recorderPanel.capturingwhatValue", {
          capturingWhat: capturingWhat(recorder, msg),
          value: msg("meetings.recorderPanel.youCanUseOtherPages"),
        });
  }
  if (!upload || recorder.state === "starting") return null;
  // After Stop: the audio uploaded while it recorded, so usually only its end
  // is left; after a dropped connection it can be more.
  return msg("meetings.recorderPanel.savingTheRestOfTheAudio");
}

/** What this recording captures, as a sentence. */
function capturingWhat(recorder: MeetingRecorder, msg: OpenGeniText = defaultText): string {
  const sources = new Set(recorder.tracks.map((track) => track.source));
  const system = sources.has("system");
  if (!sources.has("microphone")) {
    return system
      ? recorder.systemAudioKind === "desktop"
        ? msg("meetings.recorderPanel.recordingYourComputerSAudio")
        : msg("meetings.recorderPanel.recordingTheTabSAudio")
      : msg("meetings.recorderPanel.recording");
  }
  return system
    ? recorder.systemAudioKind === "desktop"
      ? msg("meetings.recorderPanel.recordingYourMicrophoneAndComputerAudio")
      : msg("meetings.recorderPanel.recordingYourMicrophoneAndTabAudio")
    : msg("meetings.recorderPanel.recordingYourMicrophoneOnly");
}

/** The first track whose source went away while recording, or null. */
export function lostTrack(
  recorder: Pick<MeetingRecorder, "state" | "tracks">,
): MeetingRecorder["tracks"][number] | null {
  if (recorder.state !== "recording" && recorder.state !== "paused") return null;
  return recorder.tracks.find((track) => track.lost) ?? null;
}

/**
 * True when the microphone has delivered nothing but digital silence since it
 * opened, even after the recorder opened it again by itself (the snapshot
 * track's `silent`, by the rule of `microphoneSilenceWatch`): it is muted,
 * switched off by the system, or its connection never came up. Once it has
 * delivered any sound it is working, and a long pause in the conversation
 * never counts. Tab or computer audio is often silent, so only the
 * microphone is watched.
 */
export function useSilentMicrophone(recorder: Pick<MeetingRecorder, "state" | "tracks">): boolean {
  const microphone = recorder.tracks.find((track) => track.source === "microphone");
  return recorder.state === "recording" && Boolean(microphone?.silent) && !microphone?.lost;
}

/** Whether every track's source went away, so nothing is being recorded. */
export function nothingRecording(recorder: Pick<MeetingRecorder, "state" | "tracks">): boolean {
  return (
    recorder.state === "recording" &&
    recorder.tracks.length > 0 &&
    recorder.tracks.every((track) => track.lost)
  );
}

/**
 * What went missing, what happens next and what still records, as one line.
 * It leads with whose voice is missing: the person's own (the microphone)
 * or the call's (tab or computer audio). Paused, it says what resuming
 * will record instead, since nothing records now.
 */
export function lostTrackText(
  recorder: Pick<MeetingRecorder, "state" | "tracks" | "systemAudioKind">,
  msg: OpenGeniText = defaultText,
): string | null {
  if (!lostTrack(recorder)) return null;
  const kind = recorder.systemAudioKind;
  // What needs the person first, then what comes back by itself.
  const lost = recorder.tracks
    .filter((track) => track.lost)
    .sort((a, b) => (a.lost === "stopped" ? 0 : 1) - (b.lost === "stopped" ? 0 : 1));
  const still = recorder.tracks.find((track) => !track.lost);
  const paused = recorder.state === "paused";
  if (!still || lost.length > 1) {
    const reasons = sentence(
      lost
        .map((track) => lostReason(track, kind, msg))
        .join(msg("meetings.recorderPanel.lostReasonJoin")),
    );
    return paused
      ? msg("meetings.recorderPanel.pausedLostReasons", { reasons })
      : msg("meetings.recorderPanel.nothingRecordingReasons", { reasons });
  }
  const track = lost[0]!;
  const other = trackInSentence(still.source, kind, msg);
  if (paused) {
    return track.source === "microphone"
      ? track.lost === "reconnecting"
        ? msg("meetings.recorderPanel.pausedMicrophoneWaiting", { track: other })
        : msg("meetings.recorderPanel.pausedMicrophoneOff", { track: other })
      : kind === "desktop"
        ? msg("meetings.recorderPanel.pausedComputerAudio", { track: other })
        : msg("meetings.recorderPanel.pausedTabAudio", { track: other });
  }
  const what =
    track.source === "microphone"
      ? track.lost === "reconnecting"
        ? msg("meetings.recorderPanel.lostMicrophoneWaiting")
        : msg("meetings.recorderPanel.lostMicrophoneOff")
      : kind === "desktop"
        ? msg("meetings.recorderPanel.lostComputerAudio")
        : msg("meetings.recorderPanel.lostTabAudio");
  return msg("meetings.recorderPanel.lostTrackStillRecording", {
    lost: what,
    track: trackLabel(still.source, kind, msg),
  });
}

/** Why one track records nothing, as a clause. */
function lostReason(
  track: MeetingRecorder["tracks"][number],
  kind: MeetingRecorder["systemAudioKind"],
  msg: OpenGeniText,
): string {
  if (track.source === "microphone") {
    return track.lost === "reconnecting"
      ? msg("meetings.recorderPanel.lostReasonMicrophoneWaiting")
      : msg("meetings.recorderPanel.lostReasonMicrophoneOff");
  }
  return kind === "desktop"
    ? msg("meetings.recorderPanel.lostReasonComputerAudio")
    : msg("meetings.recorderPanel.lostReasonTabAudio");
}

/** A track's name inside a sentence: "your microphone", "tab audio". */
function trackInSentence(
  source: string,
  kind: MeetingRecorder["systemAudioKind"],
  msg: OpenGeniText,
): string {
  if (source === "microphone") return msg("meetings.recorderPanel.yourMicrophone");
  return kind === "desktop"
    ? msg("meetings.recorderPanel.computerAudioInSentence")
    : msg("meetings.recorderPanel.tabAudioInSentence");
}

/** Start with a capital letter. */
function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What brings a stopped track back with a click, or null when it comes back by itself. */
function reconnectLabel(
  track: MeetingRecorder["tracks"][number],
  systemAudioKind: MeetingRecorder["systemAudioKind"],
  msg: OpenGeniText,
): string | null {
  if (track.lost !== "stopped") return null;
  if (track.source === "microphone") return msg("meetings.recorderPanel.allowMicrophone");
  return systemAudioKind === "desktop"
    ? msg("meetings.recorderPanel.recordComputerAudioAgain")
    : msg("meetings.recorderPanel.shareTabAgain");
}

/** How long "recording again" shows after a track comes back. */
const RECOVERED_MILLISECONDS = 4_000;

/** The label of a track that just came back, for a few seconds; otherwise null. */
function useRecoveredTrack(recorder: MeetingRecorder, msg: OpenGeniText): string | null {
  const [recovered, setRecovered] = useState<string | null>(null);
  const previous = useRef(recorder.tracks);
  const { tracks, systemAudioKind } = recorder;
  const capturing = recorder.state === "recording" || recorder.state === "paused";
  useEffect(() => {
    const before = previous.current;
    previous.current = tracks;
    if (!capturing) return;
    const back = tracks.find(
      (track) =>
        !track.lost &&
        before.some((earlier) => earlier.trackNumber === track.trackNumber && earlier.lost),
    );
    if (back) setRecovered(trackLabel(back.source, systemAudioKind, msg));
  }, [tracks, capturing, systemAudioKind, msg]);
  useEffect(() => {
    if (!recovered) return;
    const timer = window.setTimeout(() => setRecovered(null), RECOVERED_MILLISECONDS);
    return () => window.clearTimeout(timer);
  }, [recovered]);
  return capturing ? recovered : null;
}

/**
 * The line under the meters. While a track's source is gone: a dot in the
 * row's colour, what's missing, and the click that brings it back when it
 * can't come back by itself; briefly, that it is back. Otherwise where the
 * audio is (`quiet` shows that only when it is held up). A failed upload
 * comes first, since then nothing reaches the server at all.
 */
function RecorderStatusLine({
  recorder,
  online,
  stalled,
  quiet = false,
}: {
  recorder: MeetingRecorder;
  online: boolean;
  stalled: boolean;
  quiet?: boolean;
}) {
  const msg = useOpenGeniText();
  const showModels = useShowTranscriptionModels();
  const recovered = useRecoveredTrack(recorder, msg);
  const silent = useSilentMicrophone(recorder);
  const [opening, setOpening] = useState(false);
  const lost = recorder.upload?.failed ? null : lostTrack(recorder);
  if (!lost) {
    if (silent && !recorder.upload?.failed) {
      return (
        <p
          className="mt-3 flex min-w-0 items-start gap-2 text-xs leading-4.5 font-medium text-og-fg-label"
          role="status"
          aria-live="polite"
        >
          <span
            aria-hidden="true"
            className="mt-1.5 size-1.5 shrink-0 rounded-full bg-og-status-waiting"
          />
          <span>
            {recorder.systemAudioKind === "desktop"
              ? msg("meetings.recorderPanel.noSoundReachesTheMicrophoneApp")
              : msg("meetings.recorderPanel.noSoundReachesTheMicrophone")}
          </span>
        </p>
      );
    }
    if (!recovered || recorder.upload?.failed) {
      const line = quiet && !stalled ? null : uploadLine(recorder, online, msg, showModels);
      if (!line) return null;
      return (
        <p
          className={cn(
            "mt-3 text-xs leading-4.5",
            stalled ? "font-medium text-og-fg-label" : "text-og-fg-muted",
          )}
          aria-live="polite"
        >
          {line}
        </p>
      );
    }
    return (
      <p
        className="mt-3 flex items-center gap-2 text-xs leading-4.5 text-og-fg-muted"
        aria-live="polite"
      >
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-og-status-idle" />
        {msg("meetings.recorderPanel.trackRecordingAgain", { track: recovered })}
      </p>
    );
  }
  // The one a click brings back: shared audio, or a microphone the browser turned off.
  const stopped = recorder.tracks.find((track) => track.lost === "stopped");
  const action = stopped ? reconnectLabel(stopped, recorder.systemAudioKind, msg) : null;
  const reconnect = async () => {
    if (!stopped) return;
    setOpening(true);
    try {
      await recorder.reconnectTrack(stopped.trackNumber);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const text =
        typeof code === "string"
          ? recorderErrorText(
              { code, message: errorMessageOf(error) } as Parameters<typeof recorderErrorText>[0],
              recorder.systemAudioKind,
              msg,
              showModels,
            )
          : null;
      toast.error(text?.title ?? msg("meetings.recorderPanel.couldNotReconnect"), {
        description: text?.body ?? (showModels ? userErrorText(error) : undefined),
      });
    } finally {
      setOpening(false);
    }
  };
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <p
        className="flex min-w-0 items-start gap-2 text-xs leading-4.5 font-medium text-og-fg-label"
        aria-live="polite"
      >
        <span
          aria-hidden="true"
          className="mt-1.5 size-1.5 shrink-0 rounded-full bg-og-status-waiting"
        />
        <span>{lostTrackText(recorder, msg)}</span>
      </p>
      {action ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={opening}
          onClick={() => void reconnect()}
          className="shrink-0 pointer-coarse:h-11"
        >
          {action}
        </Button>
      ) : null}
    </div>
  );
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True while audio is waiting on this device: offline, or online but refused for now. */
export function uploadStalled(recorder: MeetingRecorder, online: boolean): boolean {
  return uploadWait(recorder.upload, online) !== null;
}

/** Whether the browser says it's online, kept current. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online;
}

/** A level bar fed from the analyser every frame, without re-rendering React. */
function LevelMeter({
  recorder,
  trackNumber,
  label,
  paused,
  lost,
  source,
  systemAudioKind,
}: {
  recorder: MeetingRecorder;
  trackNumber: number;
  label: string;
  paused: boolean;
  source: string;
  systemAudioKind: MeetingRecorder["systemAudioKind"];
  /** Its device went away; the row says so instead of showing a level. */
  lost: MeetingRecorder["tracks"][number]["lost"];
}) {
  const msg = useOpenGeniText();
  const barRef = useRef<HTMLSpanElement>(null);
  const levels = recorder.levels;
  useEffect(() => {
    if (lost) return;
    let frame = 0;
    let smoothed = 0;
    const tick = () => {
      const level = paused ? 0 : (levels()[trackNumber] ?? 0);
      // Fast attack, slow release, so speech reads as steady movement.
      smoothed = level > smoothed ? level : smoothed * 0.88 + level * 0.12;
      if (barRef.current) barRef.current.style.transform = `scaleX(${Math.max(0.02, smoothed)})`;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [levels, trackNumber, paused, lost]);
  return (
    // Label and bar are cells of the parent grid, so every label fits its
    // column and the bars line up.
    <div className="contents">
      <span
        className={cn(
          "min-w-0 max-w-44 truncate text-xs leading-4",
          lost ? "text-og-fg-label" : "text-og-fg-muted",
        )}
        title={label}
      >
        {label}
      </span>
      {lost ? (
        <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-og-status-waiting">
          {/* It pulses while it fixes itself; still, it needs the person. */}
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full bg-og-status-waiting",
              lost === "reconnecting" && "motion-safe:animate-og-tw-pulse",
            )}
          />
          <span className="truncate">
            {lost === "reconnecting"
              ? msg("meetings.recorderPanel.trackDisconnected")
              : source === "microphone"
                ? msg("meetings.recorderPanel.trackAccessOff")
                : systemAudioKind === "desktop"
                  ? msg("meetings.recorderPanel.trackStopped")
                  : msg("meetings.recorderPanel.trackSharingEnded")}
          </span>
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="relative h-1.5 overflow-hidden rounded-full bg-og-surface-2"
        >
          <span
            ref={barRef}
            className="absolute inset-0 origin-left rounded-full bg-og-status-idle transition-transform duration-75 motion-reduce:transition-none"
            style={{ transform: "scaleX(0.02)" }}
          />
        </span>
      )}
    </div>
  );
}

function trackLabel(
  source: string,
  systemAudioKind: MeetingRecorder["systemAudioKind"],
  msg: OpenGeniText = defaultText,
): string {
  if (source === "microphone") return msg("meetings.recorderPanel.microphone");
  if (source === "system")
    return systemAudioKind === "desktop"
      ? msg("meetings.recorderPanel.computerAudio")
      : msg("meetings.recorderPanel.tabAudio");
  return msg("meetings.recorderPanel.audio");
}

/**
 * Who a track's live text is from. Beside computer or tab audio the
 * microphone is the person recording (`ownerName`, else "You") and the other
 * track is "Others". A microphone alone may pick up a whole room, so it is
 * named like its level meter.
 */
export function liveSpeakerName(
  recorder: Pick<MeetingRecorder, "tracks" | "systemAudioKind">,
  trackNumber: number,
  msg: OpenGeniText = defaultText,
  ownerName?: string | null,
): string {
  const owned = ownerLiveLaneName(
    recorder.tracks,
    trackNumber,
    ownerName?.trim() || msg("meetings.liveTranscript.you"),
    msg,
  );
  if (owned) return owned;
  const source = recorder.tracks.find((track) => track.trackNumber === trackNumber)?.source;
  return trackLabel(source ?? "", recorder.systemAudioKind, msg);
}

/** The live text the recorder has heard, as lines for {@link LiveTranscript}. */
export function recorderLiveLines(recorder: Pick<MeetingRecorder, "live">): LiveTranscriptLine[] {
  return (recorder.live ?? []).flatMap((track) => track.segments);
}

/** Why live text stopped, in the recorder's terms, from the first track's reason. */
export function liveUnavailableText(
  tracks: readonly { error: { code: string; message: string } | null }[],
  msg: OpenGeniText = defaultText,
): string {
  const code = tracks.find((track) => track.error)?.error?.code;
  const reason =
    code === "quota_exceeded"
      ? msg("meetings.recorderPanel.theLiveTranscriptionAccountHas")
      : code === "auth_error"
        ? msg("meetings.recorderPanel.theLiveTranscriptionProviderRefused")
        : code === "credential_unavailable"
          ? msg("meetings.recorderPanel.noLiveTranscriptionProviderIs")
          : code === "rate_limited" || code === "resource_exhausted" || code === "queue_overflow"
            ? msg("meetings.recorderPanel.theLiveTranscriptionProviderIs")
            : null;
  return msg("meetings.recorderPanel.liveTextIsnTAvailable", { value: reason ? ` ${reason}` : "" });
}

/** The meeting's name while it records, and renaming it without stopping. */
function RecordingTitle({ recorder }: { recorder: MeetingRecorder }) {
  const msg = useOpenGeniText();
  const inputId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const title = recorder.title?.trim() || null;
  if (editing) {
    const save = async () => {
      const next = draft.trim();
      if (!next || next === title) {
        setEditing(false);
        return;
      }
      setSaving(true);
      try {
        await recorder.rename(next);
        setEditing(false);
      } catch (error) {
        toast.error(msg("meetings.recorderPanel.couldnTRenameThisMeeting"), {
          description: error instanceof Error ? userErrorText(error) : undefined,
        });
      } finally {
        setSaving(false);
      }
    };
    return (
      <form
        className="mb-4 flex items-center gap-2 @max-[32rem]/recorder:flex-wrap"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label htmlFor={inputId} className="sr-only">
          {msg("meetings.recorderPanel.meetingTitle")}
        </label>
        <Input
          id={inputId}
          autoFocus
          value={draft}
          maxLength={300}
          placeholder={msg("meetings.recorderPanel.nameThisMeeting")}
          disabled={saving}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setEditing(false);
          }}
          className="h-9 min-w-0 flex-1 @max-[32rem]/recorder:basis-full"
        />
        <Button type="submit" size="sm" disabled={saving} className="pointer-coarse:h-11">
          {saving ? msg("meetings.recorderPanel.saving") : msg("meetings.recorderPanel.save")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={saving}
          onClick={() => setEditing(false)}
          className="pointer-coarse:h-11"
        >
          {msg("meetings.recorderPanel.cancel")}
        </Button>
      </form>
    );
  }
  return (
    <div className="mb-4 flex min-w-0 items-center gap-1">
      <p
        className={cn(
          "min-w-0 truncate text-sm leading-5 font-medium",
          title ? "text-og-fg" : "text-og-fg-muted",
        )}
      >
        {title ?? msg("meetings.recorderPanel.namedForYou")}
      </p>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        onClick={() => {
          setDraft(title ?? "");
          setEditing(true);
        }}
        className="shrink-0 text-og-fg-label pointer-coarse:h-11"
      >
        <PencilIcon aria-hidden="true" />
        {title ? msg("meetings.recorderPanel.rename") : msg("meetings.recorderPanel.nameIt")}
      </Button>
    </div>
  );
}

function RecorderLiveTranscript({
  recorder,
  viewerName,
}: {
  recorder: MeetingRecorder;
  viewerName: string | null;
}) {
  const msg = useOpenGeniText();
  const live = recorder.live;
  const lines = useMemo(() => recorderLiveLines({ live: live ?? null }), [live]);
  if (!live || live.length === 0) return null;
  const status = liveStatus(live, msg);
  if (lines.length === 0 && live.every((track) => track.state === "unavailable")) {
    // Nothing to read, so no empty box: one line says it and that nothing is lost.
    return (
      <p
        className="mt-3 flex items-start gap-2 rounded-[10px] border border-og-border bg-og-surface-2/60 px-3 py-2 text-xs leading-4.5 text-og-fg-label"
        aria-live="polite"
      >
        <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-og-fg-muted" />
        {liveUnavailableText(live, msg)}
      </p>
    );
  }
  return (
    <LiveTranscript
      className="mt-4 border-t border-og-border pt-4"
      lines={lines}
      partials={live.map((track) => ({ trackNumber: track.trackNumber, text: track.partial }))}
      tracks={recorder.tracks}
      speakerName={(trackNumber) => liveSpeakerName(recorder, trackNumber, msg, viewerName)}
      status={status}
      empty={
        recorder.state === "paused"
          ? msg("meetings.recorderPanel.pausedNothingIsHeardUntil")
          : msg("meetings.recorderPanel.listeningWhatSSaidShows")
      }
    />
  );
}

/** The pulsing dot, the state in a word and the clock of a recording under way. */
function RecordingClock({
  recorder,
  stalled: offline,
}: {
  recorder: MeetingRecorder;
  stalled: boolean;
}) {
  const msg = useOpenGeniText();
  const paused = recorder.state === "paused";
  // Every source went away: the clock runs on, but nothing is heard.
  const silent = nothingRecording(recorder);
  const stalled = offline || silent;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="relative flex size-3 shrink-0" aria-hidden="true">
        {!paused ? (
          <span
            className={cn(
              "absolute inset-0 animate-og-tw-ping rounded-full motion-reduce:animate-none",
              stalled ? "bg-og-status-waiting/60" : "bg-og-status-failed/60",
            )}
          />
        ) : null}
        <span
          className={cn(
            "relative size-3 rounded-full",
            paused ? "bg-og-fg-subtle" : stalled ? "bg-og-status-waiting" : "bg-og-status-failed",
          )}
        />
      </span>
      <div className="min-w-0">
        <p className="text-sm leading-5 font-medium text-og-fg">
          {recorder.state === "stopping"
            ? msg("meetings.recorderPanel.finishing")
            : paused
              ? msg("meetings.recorderPanel.paused")
              : silent
                ? msg("meetings.recorderPanel.notRecording")
                : stalled
                  ? msg("meetings.recorderPanel.recordingNotUploading")
                  : msg("meetings.recorderPanel.recording2")}
        </p>
        <p
          className="text-2xl leading-8 font-semibold tracking-[-0.5px] text-og-fg tabular-nums"
          role="timer"
          aria-live="off"
        >
          {formatClock(recorder.elapsedMilliseconds)}
        </p>
      </div>
    </div>
  );
}

/** Pause or Resume, and Stop. */
function RecordingControls({
  recorder,
  onStopped,
}: {
  recorder: MeetingRecorder;
  onStopped?: ((recordingId: string) => void) | undefined;
}) {
  const msg = useOpenGeniText();
  const paused = recorder.state === "paused";
  const stopping = recorder.state === "stopping";
  const recordingId = recorder.recordingId;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={stopping}
        onClick={() => (paused ? recorder.resume() : recorder.pause())}
        className="rounded-[10px] pointer-coarse:h-11 @max-[32rem]/recorder:flex-1"
      >
        {paused ? <PlayIcon aria-hidden="true" /> : <PauseIcon aria-hidden="true" />}
        {paused ? msg("meetings.recorderPanel.resume") : msg("meetings.recorderPanel.pause")}
      </Button>
      <Button
        type="button"
        disabled={stopping}
        onClick={() => {
          void recorder.stop().then(() => {
            if (recordingId) onStopped?.(recordingId);
          });
        }}
        className="rounded-[10px] pointer-coarse:h-11 @max-[32rem]/recorder:flex-1"
      >
        <SquareIcon aria-hidden="true" className="fill-current" />
        {msg("meetings.recorderPanel.stop")}
      </Button>
    </>
  );
}

/**
 * The recording on the meeting's own page while this device records it, so
 * taking notes there never hides that it is still recording or how to end it:
 * the state and clock with Pause and Stop. Says so only when the connection
 * keeps the audio on this device.
 */
export function RecordingBar({
  recorder,
  onStopped,
  onAddImage,
}: {
  recorder: MeetingRecorder;
  /** After Stop, with the recording that stopped. */
  onStopped?: ((recordingId: string) => void) | undefined;
  /** Pins a picture to this moment; absent when this viewer can't add one. */
  onAddImage?: (() => void) | undefined;
}) {
  const msg = useOpenGeniText();
  const online = useOnline();
  const stalled = uploadStalled(recorder, online);
  return (
    <div className={RECORDER_CONTAINER}>
      <section
        aria-label={msg("meetings.recorderPanel.recording2")}
        className="rounded-[14px] border border-og-border bg-og-surface-1 px-5 py-4 shadow-[0_1px_2px_rgb(0_0_0/0.04)] @max-[32rem]/recorder:p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <RecordingClock recorder={recorder} stalled={stalled} />
          <div className="flex shrink-0 items-center gap-2 @max-[32rem]/recorder:w-full">
            {onAddImage ? <AddImageButton variant="outline" onClick={onAddImage} /> : null}
            <RecordingControls recorder={recorder} onStopped={onStopped} />
          </div>
        </div>
        <RecorderStatusLine recorder={recorder} online={online} stalled={stalled} quiet />
        <ScreenshotShortcutLine className="mt-2 text-xs leading-4.5 text-og-fg-muted" />
      </section>
    </div>
  );
}

/**
 * Add image, beside a recording's controls: named where there is room, and
 * an icon on a phone's width, where Pause and Stop keep their words.
 */
function AddImageButton({
  variant,
  onClick,
  adding = false,
}: {
  variant: "outline" | "ghost";
  onClick: () => void;
  adding?: boolean;
}) {
  const msg = useOpenGeniText();
  return (
    <Button
      type="button"
      variant={variant}
      onClick={onClick}
      aria-busy={adding || undefined}
      title={msg("meetings.images.addImageOrPaste")}
      className="rounded-[10px] pointer-coarse:h-11 @max-[32rem]/recorder:w-9 @max-[32rem]/recorder:shrink-0 @max-[32rem]/recorder:px-0 @max-[32rem]/recorder:pointer-coarse:w-11"
    >
      {adding ? (
        <LoaderCircleIcon aria-hidden="true" className="animate-og-tw-spin" />
      ) : (
        <ImagePlusIcon aria-hidden="true" />
      )}
      <span className="@max-[32rem]/recorder:sr-only">
        {adding ? msg("meetings.images.adding") : msg("meetings.images.addImage")}
      </span>
    </Button>
  );
}

/**
 * Adds a picture to the meeting this device records, at this moment: chosen
 * from the device, or pasted anywhere on the page. Shown once the recording
 * exists on the server, where the picture goes.
 */
function RecordingImageButton({
  recorder,
  recordings,
}: {
  recorder: MeetingRecorder;
  recordings: RecordingsClientOverride["recordings"];
}) {
  const target = useRecordingImageTarget(recorder, recordings);
  if (!target) return null;
  return (
    <RecordingImageButtonContent
      recorder={recorder}
      recordingId={target.recordingId}
      workspaceId={target.workspaceId}
      recordings={recordings}
    />
  );
}

/**
 * Where pictures of the meeting this device records go: its recording once
 * it exists on the server, in the meeting's own workspace (which may not be
 * the one shown). Null before then, and in a host without a client.
 */
function useRecordingImageTarget(
  recorder: MeetingRecorder,
  recordings: RecordingsClientOverride["recordings"],
): { recordingId: string; workspaceId: string } | null {
  const session = useContext(OpenGeniContext);
  const workspaceId = useMeetingRecorderWorkspaceId() ?? session?.workspaceId ?? null;
  if (!recordings && !session?.client) return null;
  if (!workspaceId) return null;
  if (!recorder.recordingId || !recorder.upload?.created) return null;
  return { recordingId: recorder.recordingId, workspaceId };
}

/** How often the live panel checks for images added elsewhere, such as a phone; as the meeting's page does. */
const LIVE_IMAGES_POLL_MS = 15_000;

/**
 * The images of the meeting being recorded, under its controls, so a
 * screenshot taken with the shortcut in another app, or a photo from a
 * phone, is still there to see when the person comes back.
 */
function RecordingImageStrip({
  recorder,
  recordings,
}: {
  recorder: MeetingRecorder;
  recordings: RecordingsClientOverride["recordings"];
}) {
  const target = useRecordingImageTarget(recorder, recordings);
  if (!target) return null;
  return (
    <RecordingImageStripContent
      recordingId={target.recordingId}
      workspaceId={target.workspaceId}
      recordings={recordings}
    />
  );
}

function RecordingImageStripContent({
  recordingId,
  workspaceId,
  recordings,
}: {
  recordingId: string;
  workspaceId: string;
  recordings: RecordingsClientOverride["recordings"];
}) {
  // Images added on this page (Add image, paste, the desktop shortcut) show
  // at once; ones from another device within a poll.
  const images = useRecordingImages(recordingId, {
    workspaceId,
    pollIntervalMs: LIVE_IMAGES_POLL_MS,
    ...(recordings ? { recordings } : {}),
  });
  if (!images.supported) return null;
  return <MeetingImageStrip images={images.images} className="mt-4" />;
}

function RecordingImageButtonContent({
  recorder,
  recordingId,
  workspaceId,
  recordings,
}: {
  recorder: MeetingRecorder;
  recordingId: string;
  workspaceId: string;
  recordings: RecordingsClientOverride["recordings"];
}) {
  const msg = useOpenGeniText();
  // Adds only: the strip below the controls lists the meeting's pictures.
  const images = useRecordingImages(recordingId, {
    enabled: false,
    workspaceId,
    ...(recordings ? { recordings } : {}),
  });
  const addImage = images.add;
  const add = useCallback(
    async (input: Parameters<typeof addImage>[0]) => {
      const added = await addImage(input);
      toast.success(
        msg("meetings.images.addedAt", { time: formatClock(input.positionMilliseconds) }),
      );
      return added;
    },
    [addImage, msg],
  );
  const adder = useMeetingImageAdder(images.supported ? add : null);
  const elapsed = useRef(recorder.elapsedMilliseconds);
  elapsed.current = recorder.elapsedMilliseconds;
  const position = useCallback(() => elapsed.current, []);
  useMeetingImagePaste(images.supported ? adder : null, position);
  const picker = useMeetingImagePicker(images.supported ? adder : null, position);
  // In a desktop app: pick a window or screen, or still a file.
  const screens = useMeetingScreenPicker(images.supported ? adder : null, position, picker.open);
  if (!images.supported) return null;
  return (
    <>
      <AddImageButton
        variant="ghost"
        onClick={screens?.open ?? picker.open}
        adding={adder.pending.length > 0}
      />
      {picker.input}
      {screens?.dialog}
    </>
  );
}

function RecorderPanelContent({
  recorder,
  onStopped,
  onOpenNotes,
  liveTranscript = null,
  defaultLanguage,
  autoStart = null,
  externalRef = null,
  notice = null,
  viewerName = null,
  recordings,
}: {
  /** Null while the capture code loads. */
  recorder: MeetingRecorder | null;
  /** After Stop, with the recording to open. */
  onStopped?: ((recordingId: string) => void) | undefined;
  /** Opens the meeting being recorded, where its notepad is. */
  onOpenNotes?: ((recordingId: string) => void) | undefined;
  /** Offer the live transcript preview; null when the workspace has no live model. */
  liveTranscript?: { defaultOn: boolean; usdPerHour?: number | null } | null;
  /**
   * The workspace's meeting language; null detects it. Undefined while it
   * isn't known: a meeting started then names no language, and the server
   * uses the workspace's.
   */
  defaultLanguage?: string | null | undefined;
  /**
   * Start recording as soon as the recorder is ready, with this panel's
   * defaults, as a desktop call notification asked. `take` returns the
   * request once, so it starts one recording.
   */
  autoStart?: {
    pending: boolean;
    take: () => MeetingStartRequest | null;
  } | null;
  /** The host's own id for what new recordings belong to, such as a project. */
  externalRef?: string | null | undefined;
  /** A short line shown before every start, such as a reminder to tell the people present. */
  notice?: ReactNode;
  /** The person recording's name, for their microphone's live text beside computer or tab audio. */
  viewerName?: string | null | undefined;
  /** A recordings client to add pictures with instead of the app's, as the Meetings page takes. */
  recordings?: RecordingsClientOverride["recordings"];
}) {
  const msg = useOpenGeniText();
  const showModels = useShowTranscriptionModels();
  const titleId = useId();
  const tabAudioId = useId();
  const [title, setTitle] = useState("");
  const [languageChoice, setLanguage] = useState<string | null>(null);
  const language = languageChoice ?? defaultLanguage ?? DETECT_LANGUAGE;
  const desktopAudio = recorder?.systemAudioKind === "desktop";
  // In the desktop app computer audio is on unless turned off; a browser's
  // share prompt is something to opt into.
  const [tabAudioChoice, setTabAudio] = useState<boolean | null>(null);
  const tabAudio = tabAudioChoice ?? desktopAudio;
  const [liveChoice, setLiveChoice] = useState<boolean | null>(null);
  const liveOn = liveTranscript ? (liveChoice ?? liveTranscript.defaultOn) : false;
  const [errorDismissed, setErrorDismissed] = useState(false);
  const online = useOnline();
  const state = recorder?.state ?? "idle";
  const live = state === "recording" || state === "paused" || state === "stopping";

  /**
   * `guess` is the app's name for the meeting, used only when nobody typed
   * one; `calendarEvent` the calendar event it is of, which names it;
   * `callApp` the app its call is in.
   */
  const start = async (
    titleText: string = title,
    guess?: string,
    calendarEvent?: MeetingStartRequest["calendarEvent"],
    callApp?: string,
  ) => {
    if (!recorder) return;
    setErrorDismissed(false);
    const name = titleText.trim();
    const guessed = guess?.trim();
    await recorder.start({
      // Unnamed, Opengeni names it: after the calendar event at the time, or
      // from the conversation once its notes are written.
      ...(name ? { title: name } : guessed ? { title: guessed, titleSource: "app" as const } : {}),
      systemAudio: tabAudio,
      ...(liveOn ? { liveTranscript: true } : {}),
      ...(externalRef ? { externalRef } : {}),
      ...(calendarEvent ? { calendarEvent } : {}),
      ...(callApp ? { callApp } : {}),
      // Names their microphone in the transcript when Opengeni has no name for them.
      ...(viewerName?.trim() ? { ownerName: viewerName } : {}),
      // Sent even when it's the workspace's, so this meeting keeps it.
      transcription:
        languageChoice === null && defaultLanguage === undefined
          ? {}
          : { language: language === DETECT_LANGUAGE ? null : language },
    });
  };
  // After an earlier recording stopped or failed too, as a click on Start would.
  const autoStartReady = Boolean(
    autoStart?.pending && recorder?.supported && canStartRecording(state),
  );
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    if (!autoStartReady) return;
    const request = autoStart?.take();
    if (!request) return;
    // The call app's name is a guess: a title already typed wins over it.
    if (request.titleSource === "app") {
      void startRef.current(undefined, request.title, request.calendarEvent, request.callApp);
      return;
    }
    // A start without a title (the Start recording key) keeps one already typed, as the button does.
    if (request.title) setTitle(request.title);
    void startRef.current(request.title || undefined);
  }, [autoStart, autoStartReady]);

  if (recorder && !recorder.supported) {
    return (
      <Notice tone="muted" title={msg("meetings.recorderPanel.thisBrowserCanTRecord")}>
        {msg("meetings.recorderPanel.useACurrentVersionOf2")}
      </Notice>
    );
  }

  if (recorder && live) {
    const stalled = uploadStalled(recorder, online);
    const recordingId = recorder.recordingId;
    return (
      <section
        aria-label={msg("meetings.recorderPanel.recording2")}
        className="rounded-[14px] border border-og-border bg-og-surface-1 p-5 shadow-[0_1px_2px_rgb(0_0_0/0.04)] @max-[32rem]/recorder:p-4"
      >
        <RecordingTitle recorder={recorder} />
        <div className="flex flex-wrap items-center gap-x-6 gap-y-4">
          <RecordingClock recorder={recorder} stalled={stalled} />
          <div className="grid min-w-48 flex-1 grid-cols-[minmax(0,max-content)_minmax(4rem,1fr)] items-center gap-x-3 gap-y-2">
            {recorder.tracks.map((track) => (
              <LevelMeter
                key={track.trackNumber}
                recorder={recorder}
                trackNumber={track.trackNumber}
                label={trackLabel(track.source, recorder.systemAudioKind, msg)}
                paused={state === "paused"}
                lost={track.lost}
                source={track.source}
                systemAudioKind={recorder.systemAudioKind}
              />
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-2 @max-[32rem]/recorder:w-full">
            <RecordingImageButton recorder={recorder} recordings={recordings} />
            {onOpenNotes && recordingId && recorder.upload?.created ? (
              <Button
                type="button"
                variant="ghost"
                onClick={() => onOpenNotes(recordingId)}
                title={msg("meetings.recorderPanel.takeNotes")}
                className="rounded-[10px] pointer-coarse:h-11 @max-[32rem]/recorder:w-9 @max-[32rem]/recorder:shrink-0 @max-[32rem]/recorder:px-0 @max-[32rem]/recorder:pointer-coarse:w-11"
              >
                <NotebookPenIcon aria-hidden="true" />
                <span className="@max-[32rem]/recorder:sr-only">
                  {msg("meetings.recorderPanel.takeNotes")}
                </span>
              </Button>
            ) : null}
            <RecordingControls recorder={recorder} onStopped={onStopped} />
          </div>
        </div>
        <RecordingImageStrip recorder={recorder} recordings={recordings} />
        <RecorderStatusLine recorder={recorder} online={online} stalled={stalled} />
        <ScreenshotShortcutLine className="mt-2 text-xs leading-4.5 text-og-fg-muted" />
        <RecorderLiveTranscript recorder={recorder} viewerName={viewerName} />
      </section>
    );
  }

  const starting = state === "starting";
  const error = recorder?.error && !errorDismissed ? recorder.error : null;
  const startHint = recorderHint(
    {
      desktopAudio,
      starting,
      tabAudio,
      systemAudioSupported: Boolean(recorder?.systemAudioSupported),
    },
    msg,
  );
  return (
    <section aria-label={msg("meetings.recorderPanel.newRecording")} className="grid gap-3">
      <form
        className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[14px] border border-og-border bg-og-surface-1 p-2 pl-4 shadow-[0_1px_2px_rgb(0_0_0/0.04)] @max-[32rem]/recorder:flex-col @max-[32rem]/recorder:items-stretch @max-[32rem]/recorder:p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        {/* The name keeps at least 16rem: where the choices beside it don't
            fit too, they wrap onto their own line instead of squeezing it. */}
        <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-3 @max-[32rem]/recorder:flex-none">
          <MicIcon
            aria-hidden="true"
            className="size-4 shrink-0 text-og-fg-subtle @max-[32rem]/recorder:hidden"
          />
          <label htmlFor={titleId} className="sr-only">
            {msg("meetings.recorderPanel.meetingTitle")}
          </label>
          <Input
            id={titleId}
            value={title}
            maxLength={300}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={msg("meetings.recorderPanel.nameThisMeetingOptional")}
            className="h-9 min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 og-dark:bg-transparent"
            disabled={starting}
          />
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 @max-[32rem]/recorder:ml-0 @max-[32rem]/recorder:flex-col @max-[32rem]/recorder:items-stretch">
          {recorder?.systemAudioSupported ? (
            <label
              htmlFor={tabAudioId}
              className="flex shrink-0 cursor-pointer items-center gap-2 text-sm leading-5 text-og-fg-label select-none pointer-coarse:min-h-11 @max-[32rem]/recorder:self-start"
              title={
                desktopAudio
                  ? msg("meetings.recorderPanel.recordsTheOtherPeopleIn")
                  : msg("meetings.recorderPanel.recordsTheOtherPeopleIn2")
              }
            >
              <Checkbox
                id={tabAudioId}
                checked={tabAudio}
                disabled={starting}
                onCheckedChange={setTabAudio}
              />
              {desktopAudio
                ? msg("meetings.recorderPanel.includeComputerAudio")
                : msg("meetings.recorderPanel.includeATabSAudio")}
            </label>
          ) : null}
          <RecorderOptions
            language={language}
            onLanguageChange={setLanguage}
            live={
              liveTranscript
                ? {
                    on: liveOn,
                    usdPerHour: liveTranscript.usdPerHour ?? null,
                    onChange: setLiveChoice,
                  }
                : null
            }
            disabled={starting}
          />
          <Button
            type="submit"
            disabled={!recorder || starting}
            className="shrink-0 rounded-[10px] pointer-coarse:h-11 @max-[32rem]/recorder:w-full"
          >
            <CircleIcon
              aria-hidden="true"
              className="fill-og-status-failed text-og-status-failed"
            />
            {starting
              ? msg("meetings.recorderPanel.starting")
              : msg("meetings.recorderPanel.startRecording")}
          </Button>
        </div>
      </form>
      {error ? (
        <Notice
          tone="failed"
          title={recorderErrorText(error, recorder?.systemAudioKind, msg).title}
          onDismiss={() => setErrorDismissed(true)}
        >
          {
            recorderErrorText(
              error,
              recorder?.systemAudioKind,
              msg,
              showModels,
              Boolean(recorder?.recordingId),
            ).body
          }
        </Notice>
      ) : null}
      {notice ? <p className="px-1 text-sm leading-5 text-og-fg-label">{notice}</p> : null}
      <p className="px-1 text-xs leading-4.5 text-og-fg-muted" aria-live="polite">
        {startHint}
      </p>
    </section>
  );
}

/**
 * The meeting's language and the live transcript: set once in Meetings
 * settings, so they wait in one small menu beside Start instead of crowding it.
 */
export function RecorderOptions({
  language,
  onLanguageChange,
  live,
  disabled,
  defaultOpen = false,
}: {
  language: string;
  onLanguageChange: (language: string) => void;
  live: { on: boolean; usdPerHour: number | null; onChange: (on: boolean) => void } | null;
  disabled: boolean;
  /** Tests open it without a pointer. */
  defaultOpen?: boolean;
}) {
  const msg = useOpenGeniText();
  const options = meetingLanguageOptions(
    language,
    msg("meetings.recorderPanel.detectLanguage"),
    msg,
  );
  const current = options.find((option) => option.value === language)?.label ?? language;
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          disabled={disabled}
          aria-label={msg("meetings.recorderPanel.recordingOptionsLanguage", { language: current })}
          className="shrink-0 rounded-[10px] text-og-fg-label pointer-coarse:h-11 @max-[32rem]/recorder:-ml-3 @max-[32rem]/recorder:self-start"
        >
          <LanguagesIcon aria-hidden="true" />
          {current}
          <ChevronDownIcon aria-hidden="true" className="text-og-fg-subtle" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {/* The live transcript first, so it never hides below the languages. */}
        {live ? (
          <>
            <DropdownMenuCheckboxItem
              checked={live.on}
              onCheckedChange={(checked) => live.onChange(checked === true)}
              onSelect={(event) => event.preventDefault()}
            >
              {msg("meetings.recorderPanel.liveTranscript")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuNote>
              {[msg("meetings.recorderPanel.showsWhatSSaidAs"), liveCostHint(live.usdPerHour, msg)]
                .filter(Boolean)
                .join(" ")}
            </DropdownMenuNote>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuLabel>{msg("meetings.recorderPanel.meetingLanguage")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={language} onValueChange={onLanguageChange}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * What the live preview adds to the bill, where it's switched on; empty when
 * this workspace isn't charged by the hour for it.
 */
export function liveCostHint(usdPerHour: number | null, msg: OpenGeniText = defaultText): string {
  return usdPerHour !== null
    ? msg("meetings.recorderPanel.theLiveTranscriptAddsAbout", { value: usdPerHour.toFixed(2) })
    : "";
}

function recorderHint(
  {
    desktopAudio,
    starting,
    tabAudio,
    systemAudioSupported,
  }: {
    desktopAudio: boolean;
    starting: boolean;
    tabAudio: boolean;
    systemAudioSupported: boolean;
  },
  msg: OpenGeniText = defaultText,
): string {
  return desktopAudio
    ? starting
      ? msg("meetings.recorderPanel.startingAllowTheMicrophoneAnd")
      : tabAudio
        ? msg("meetings.recorderPanel.recordsYourMicrophoneAndEverything")
        : msg("meetings.recorderPanel.microphoneOnlySoPeopleOn")
    : starting
      ? tabAudio
        ? msg("meetings.recorderPanel.startingAllowTheMicrophoneIf")
        : msg("meetings.recorderPanel.startingAllowTheMicrophoneIf2")
      : tabAudio
        ? msg("meetings.recorderPanel.yourBrowserAsksWhatTo")
        : systemAudioSupported
          ? msg("meetings.recorderPanel.recordsYourMicrophoneForA")
          : msg("meetings.recorderPanel.recordsYourMicrophoneTellEveryone");
}

/**
 * The recorder lays itself out by its own width, not the window's: a host
 * side panel, a split view or a narrow desktop window gives it a phone's
 * width in a wide window. Its parts query this container.
 */
const RECORDER_CONTAINER = "@container/recorder min-w-0";

export function RecorderPanel({
  showTranscriptionModels,
  ...props
}: ComponentProps<typeof RecorderPanelContent> & {
  /**
   * Whether errors may name transcription models and their providers. False
   * says what went wrong without the server's own words. Default: true.
   */
  showTranscriptionModels?: boolean;
}) {
  return (
    <MeetingsOverlayScope>
      <TranscriptionModelNamesProvider show={showTranscriptionModels}>
        <div className={RECORDER_CONTAINER}>
          <RecorderPanelContent {...props} />
        </div>
      </TranscriptionModelNamesProvider>
    </MeetingsOverlayScope>
  );
}
