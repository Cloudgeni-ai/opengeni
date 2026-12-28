import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";
import { ChevronDownIcon, PhoneOffIcon, RotateCcwIcon, Volume2Icon, XIcon } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import {
  COMPOSER_VOICE_INPUT_START_EVENT,
  composerVoiceEventScope,
} from "../../composer-voice-events";
import { isRegionRestricted } from "../../inference-region";
import { cn } from "../../lib/cn";
import { useComposerFooterSignal } from "../../lib/composer-footer-signals";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { useOpenGeniText } from "../../messages/runtime";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../dropdown-menu";
import { useMicrophoneAccess } from "../microphone-access";
import { useRealtimeBusySecondsLeft } from "../busy-seconds-left";
import { realtimeBusyRetryParts, realtimeErrorText } from "../microphone-failure-text";
import {
  CODEX_LIVE_MODEL,
  type RealtimeLoadState,
  type RealtimeModelOption,
} from "../session-realtime";
import { cameraShareSupported, screenShareSupported } from "../video-share";
import { RealtimeVideoTile } from "../video-tile";
import {
  CAMERA_DENIED_NOTICE_MS,
  RealtimeMuteButton,
  RealtimeVideoButton,
  cameraCanFlip,
  videoPermissionDenied,
  voiceButtonTone,
  voiceChevronTone,
} from "./call-buttons";
import {
  END_CALL_CHEVRON_TONE,
  END_CALL_TONE,
  RealtimeActionGlyph,
  RealtimeComposerGlow,
  RealtimeRecordingMark,
  RealtimeStatusDot,
  statusContent,
} from "./call-status";
import { RealtimeModelPickerMenu } from "./model-picker";
import type { RealtimeModelProvider } from "./providers";
import {
  RealtimeDiagnosticsMenu,
  RealtimeVoiceLanguageMenu,
  type RealtimeVoiceMenuMode,
  VoiceSettingsTip,
  voiceSettingsErrorText,
} from "./voice-menus";

/** How long a call reconnects before it says so in words. */
const RECONNECTING_TEXT_DELAY_MS = 2_000;

/** Microphone failures a call doesn't retry by itself. */
const MICROPHONE_WAITS_FOR_PERSON: ReadonlySet<SessionRealtimeControllerSnapshot["microphone"]> =
  new Set(["permission_denied", "device_not_found", "device_unavailable", "acquisition_failed"]);

/**
 * The longest "End call" that a phone row has room for beside its other
 * controls, in characters. The English one just fits on a 390px screen; a
 * longer translation shows its icon alone there.
 */
const LONG_END_LABEL = "End call".length;

export function RealtimeVoiceControl(props: {
  snapshot: SessionRealtimeControllerSnapshot;
  canStart: boolean;
  admissionBlocker?: string | null | undefined;
  modelAvailable: boolean;
  /**
   * Whether what voice needs here has loaded (`ready` by default). While
   * `loading`, a blocker reads as "Checking voice" instead of a setup step;
   * `failed` says voice couldn't load.
   */
  loadState?: RealtimeLoadState | undefined;
  selectionDisabled?: boolean | undefined;
  /** Prefer `bottom` on home/new-session; `top` for the docked session composer. */
  menuSide?: "top" | "bottom" | undefined;
  /**
   * `split` = start + model chevron at every breakpoint (public SDK default).
   * `split-desktop` = chevron from `sm` up; below that the host owns selection.
   * Inside a container-responsive Composer.Root, `sm` follows that composer.
   * `settings-only` = language (when supported) and call actions, without
   * provider or model names in the control, its menu, or its failure feedback.
   * `none` = start button only.
   */
  modelMenu?: RealtimeVoiceMenuMode | undefined;
  /**
   * The composer's primary button: filled and round, like Send. `when-empty`:
   * filled only while the composer has nothing to send, so Send stays the one
   * filled button once there is.
   */
  primary?: boolean | "when-empty" | undefined;
  /** Ignored in `settings-only` because diagnostics can include provider details. */
  showDiagnostics?: boolean | undefined;
  /** Extra classes on the in-bar mute cluster (e.g. `max-sm:hidden` when mutes live in “+”). */
  muteControlsClassName?: string | undefined;
  /**
   * @deprecated Replies play through the realtime controller's own audio
   * element; this control no longer renders one.
   */
  audioRef?: RefObject<HTMLAudioElement | null> | undefined;
  selectedModel?: RealtimeModelOption | undefined;
  models?: readonly RealtimeModelOption[] | undefined;
  onSelectModel?: ((modelId: string) => void) | undefined;
  onStart: () => Promise<void>;
  /**
   * The caller is likely to start (pointer over or focus on the start button,
   * or the voice menu opened): prepare the connection so starting is faster.
   */
  onPrepare?: (() => Promise<void>) | undefined;
  onStop: () => Promise<void>;
  onRetry: () => Promise<void>;
  onRetryAudibleOutput: () => Promise<void>;
  onSetInputMuted: (muted: boolean) => void;
  onSetOutputMuted: (muted: boolean) => void;
  /**
   * Hear the voice again after the person asked it to be quiet
   * (`snapshot.voiceQuiet`). Needed where the deployment has the spoken stop.
   */
  onHearVoiceAgain?: (() => void) | undefined;
  /**
   * Live video on the call; the camera and screen buttons show while it is
   * available, and what is shared (`track`) shows live in a floating tile.
   */
  video?:
    | {
        available: boolean;
        source: "camera" | "screen" | null;
        track?: MediaStreamTrack | null | undefined;
      }
    | undefined;
  /** Start sharing the camera or screen, or stop with null. */
  onShareVideo?: ((kind: "camera" | "screen" | null) => Promise<void>) | undefined;
  /** Switch the shared camera between front and back (the tile's switch button). */
  onFlipCamera?: (() => Promise<void>) | undefined;
}) {
  const t = useOpenGeniText();
  const reduceMotion = useReducedMotion();
  const [videoFailed, setVideoFailed] = useState(false);
  const [cameraDenied, setCameraDenied] = useState(false);
  const shareVideo = props.onShareVideo;
  const videoSource = props.video?.source ?? null;
  const toggleVideo = useCallback(
    (kind: "camera" | "screen") => {
      if (!shareVideo) return;
      setVideoFailed(false);
      setCameraDenied(false);
      // A denied camera or a cancelled screen picker leaves the call on voice;
      // a camera that was not allowed says so (a cancelled picker needs not).
      void shareVideo(videoSource === kind ? null : kind).catch((error: unknown) => {
        setVideoFailed(true);
        if (kind === "camera" && videoPermissionDenied(error)) setCameraDenied(true);
      });
    },
    [shareVideo, videoSource],
  );
  useEffect(() => {
    if (!cameraDenied) return;
    const timer = setTimeout(() => setCameraDenied(false), CAMERA_DENIED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [cameraDenied]);
  const flipCamera = props.onFlipCamera;
  const videoTrack = props.video?.track ?? null;
  const showVideo = props.video?.available === true && shareVideo !== undefined;
  const showPurchasePrompts = useShowPurchasePrompts();
  const modelMenu = props.modelMenu ?? "split";
  const settingsOnly = modelMenu === "settings-only";
  const selectedModel = props.selectedModel ?? {
    ...CODEX_LIVE_MODEL(t),
    available: props.modelAvailable,
    unavailableReason: props.modelAvailable ? null : CODEX_LIVE_MODEL(t).unavailableReason,
  };
  const models = props.models ?? [selectedModel];
  // A page that can't use the microphone can't start voice; say so up front
  // rather than after a start that would fail.
  const microphone = useMicrophoneAccess();
  const startable = props.canStart && microphone === "unknown";
  // Until the catalog is known, the list holds only a placeholder Codex Live;
  // list it only once it is real or usable.
  const modelsKnown = (props.loadState ?? "ready") === "ready" || props.modelAvailable;
  const errorText = settingsOnly
    ? voiceSettingsErrorText(t, props.snapshot, showPurchasePrompts)
    : realtimeErrorText(t, props.snapshot, "browser");
  const status = statusContent(
    t,
    props.snapshot,
    props.modelAvailable,
    props.canStart,
    props.admissionBlocker ?? null,
    selectedModel.unavailableCode ?? null,
    props.loadState ?? "ready",
    microphone,
    showPurchasePrompts,
    settingsOnly,
    errorText,
  );
  const modeOwned = props.snapshot.mode?.state === "active";
  // The voice service is too busy for this call, which keeps trying by itself.
  // Another try now would only be refused, so the main action cancels.
  const busy = modeOwned && status.phase === "busy";
  const busySecondsLeft = useRealtimeBusySecondsLeft(props.snapshot.busyRetry);
  const busyText = busy ? realtimeBusyRetryParts(t, props.snapshot, busySecondsLeft) : null;
  const retryConnection =
    modeOwned &&
    !busy &&
    props.snapshot.status !== "stopping" &&
    props.snapshot.status !== "active" &&
    props.snapshot.diagnostic?.recoverable === true;
  // A lost connection is retried by itself, so the main action still hangs up
  // and another try is in the menu. Only a microphone the person has to allow
  // or plug in waits for them: then trying again is the main action.
  const retryIsMain = retryConnection && MICROPHONE_WAITS_FOR_PERSON.has(props.snapshot.microphone);
  // Silence that isn't explained looks like a broken call, so this comes before
  // everything else the row could say about a call that is connected.
  const voiceQuiet =
    modeOwned && !busy && props.snapshot.status === "active" && props.snapshot.voiceQuiet === true;
  const audioBlocked =
    !busy &&
    !voiceQuiet &&
    props.snapshot.audibleOutput === "blocked" &&
    !props.snapshot.outputMuted;
  // A call that ended in a failure keeps its reason on screen, not only in a
  // tooltip or the model menu, until the user starts again or changes model.
  const startFailed = props.snapshot.status === "error" && !modeOwned;
  const failureText =
    status.label === t("realtime.realtimeControl.voiceUnavailable")
      ? status.detail
      : !status.detail
        ? status.label
        : t("realtime.realtimeControl.labelDetail", { label: status.label, detail: status.detail });
  const mainDisabled =
    props.snapshot.status === "stopping" ||
    props.snapshot.status === "lost_owner" ||
    (!modeOwned && !startable) ||
    (props.snapshot.status === "starting" && !modeOwned);
  const cancelsStart = busy && !props.snapshot.busyRetry?.reconnecting;
  // Blocked replies have their own "Tap to hear replies" beside the main
  // action, which still hangs up.
  const mainLabel = retryIsMain
    ? t("realtime.realtimeControl.retryVoiceConnection")
    : modeOwned
      ? cancelsStart
        ? t("realtime.realtimeControl.cancelCall")
        : t("realtime.realtimeControl.endVoiceConversation")
      : !startable && (status.phase === "unavailable" || status.phase === "checking")
        ? status.detail
          ? `${status.label}: ${status.detail}`
          : status.label
        : startFailed
          ? t("realtime.realtimeControl.tryVoiceAgain")
          : t("realtime.realtimeControl.startVoice");
  // The word on the button; its accessible name says which call it is.
  const shownLabel = cancelsStart ? t("composerMessages.cancel") : mainLabel;
  const runMainAction = retryIsMain ? props.onRetry : modeOwned ? props.onStop : props.onStart;
  const onPrepare = props.onPrepare;
  const prepareStart = useCallback(() => {
    if (runMainAction !== props.onStart || !startable) return;
    void onPrepare?.().catch(() => undefined);
  }, [runMainAction, props.onStart, startable, onPrepare]);
  // While a call is open the main action hangs up. It reads as hanging up (a
  // red, labelled phone), never as a square beside the agent's Stop: ending
  // a call must not look like stopping the work.
  const endsCall = modeOwned && !retryIsMain;
  const diagnosticsVisible = !settingsOnly && props.showDiagnostics;
  // `context`: no caret. Right-click (or Shift+F10) and a long press on the
  // button open the same voice menu, so the bar keeps one round button.
  const contextModelMenu = modelMenu === "context";
  const [pickerOpen, setPickerOpen] = useState(false);
  // While the call waits for a busy service the menu has nothing to offer, and
  // the reason needs its room. So do the words about a muted voice.
  const showAttachedModelMenu =
    modelMenu !== "none" && !contextModelMenu && !busy && (!voiceQuiet || pickerOpen);
  const desktopOnlyModelMenu = modelMenu === "split-desktop";
  const menuLabel = t(
    settingsOnly
      ? "realtime.realtimeControl.voiceSettings"
      : "realtime.realtimeControl.chooseVoiceModelAndOptions",
  );
  const languages = modelsKnown ? selectedModel.languages : undefined;
  const showLanguage = settingsOnly && !!languages?.length;
  const longPressRef = useRef<{ timer: number | null; fired: boolean }>({
    timer: null,
    fired: false,
  });
  const cancelLongPress = () => {
    if (longPressRef.current.timer !== null) window.clearTimeout(longPressRef.current.timer);
    longPressRef.current.timer = null;
  };
  const [pickerProvider, setPickerProvider] = useState<RealtimeModelProvider | null>(
    selectedModel.provider,
  );
  const [pickerDirection, setPickerDirection] = useState<1 | -1>(1);
  const [failureDismissed, setFailureDismissed] = useState(false);
  useEffect(() => {
    if (!startFailed) setFailureDismissed(false);
  }, [startFailed]);
  // Planned replacements are over within a moment; a call that is really
  // reconnecting says so in words, not only by its spinner.
  const reconnecting = modeOwned && !audioBlocked && !voiceQuiet && status.phase === "reconnecting";
  const [reconnectingShown, setReconnectingShown] = useState(false);
  useEffect(() => {
    if (!reconnecting) return;
    const timer = window.setTimeout(() => setReconnectingShown(true), RECONNECTING_TEXT_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      setReconnectingShown(false);
    };
  }, [reconnecting]);
  const showReconnecting = reconnecting && reconnectingShown;
  // Connected but silent on one side (no microphone sound, or a reply that
  // never played).
  const audioFlowIssue =
    !audioBlocked &&
    !voiceQuiet &&
    props.snapshot.status === "active" &&
    status.phase === "blocked";
  const showCameraDenied = cameraDenied && modeOwned && !voiceQuiet;
  // A call that goes on while it says that something is wrong. On a phone the
  // words need the row, but the person can still be heard: muting stays.
  const liveNotice = showCameraDenied
    ? "camera"
    : voiceQuiet
      ? "quiet"
      : modeOwned && (audioBlocked || audioFlowIssue)
        ? "sound"
        : undefined;
  const callHasWords = busy || showReconnecting || liveNotice !== undefined;
  useComposerFooterSignal("realtime-attention", callHasWords || (startFailed && !failureDismissed));
  useComposerFooterSignal("realtime-busy", callHasWords);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!startFailed) return;
    // Starting dictation in this composer supersedes a stale start failure.
    const scope = composerVoiceEventScope(rootRef.current);
    if (!scope) return;
    const dismiss = () => setFailureDismissed(true);
    scope.addEventListener(COMPOSER_VOICE_INPUT_START_EVENT, dismiss);
    return () => scope.removeEventListener(COMPOSER_VOICE_INPUT_START_EVENT, dismiss);
  }, [startFailed]);

  useEffect(() => {
    if (!pickerOpen) setPickerProvider(selectedModel.provider);
  }, [pickerOpen, selectedModel.provider]);

  // No voice model can run here yet (none is connected): show no control
  // rather than a disabled one that explains a setup step to someone who
  // never asked for voice. It appears once a voice model is available, and
  // never hides a conversation or a failure that is still on screen, nor a
  // catalog that failed to load. EU-only with every voice model switched off
  // for its region: shown, switched off, saying "Not supported in EU".
  const allRegionRestricted =
    modelsKnown &&
    models.length > 0 &&
    models.every((model) => isRegionRestricted(model.unavailableCode ?? null));
  if (
    !models.some((model) => model.available) &&
    !allRegionRestricted &&
    (props.loadState ?? "ready") !== "failed" &&
    props.snapshot.status === "idle" &&
    !modeOwned
  )
    return null;

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={t("realtime.realtimeControl.realtimeVoice")}
      data-picker-side={props.menuSide ?? "top"}
      data-model-menu={modelMenu}
      data-attached-voice-menu={showAttachedModelMenu && !desktopOnlyModelMenu ? "" : undefined}
      data-call-open={modeOwned ? "" : undefined}
      data-reconnecting={showReconnecting ? "" : undefined}
      data-live-notice={liveNotice}
      data-voice-menu-open={pickerOpen ? "" : undefined}
      // The words about a muted voice need the room as a long label does.
      data-long-end-label={
        endsCall && (voiceQuiet || shownLabel.length > LONG_END_LABEL) ? "" : undefined
      }
      className={cn(
        "og-realtime-control inline-flex shrink-0 items-center",
        // The call's own controls (mutes and End call) sit together in one
        // capsule, set apart from Send when there is a draft. Its border and
        // padding overhang the row so the composer keeps its height.
        modeOwned &&
          "og-realtime-call -my-[3px] rounded-full border border-og-border bg-og-surface-2/70 p-0.5 [&:not(:last-child)]:mr-1.5 pointer-coarse:[&:not(:last-child)]:mr-2",
      )}
    >
      <RealtimeComposerGlow phase={status.phase} reduceMotion={reduceMotion === true} />
      {modeOwned &&
      (props.snapshot.recording === "starting" ||
        props.snapshot.recording === "recording" ||
        props.snapshot.recording === "interrupted") ? (
        <RealtimeRecordingMark state={props.snapshot.recording} />
      ) : null}
      <AnimatePresence initial={false}>
        {modeOwned && !busy ? (
          <motion.div
            key="realtime-mute-controls"
            data-testid="realtime-mute-controls"
            // After dictate collapses and the model slides left, bloom mutes
            // out from the primary voice control. Exit is immediate (no delay).
            initial={reduceMotion ? false : { opacity: 0, width: 0 }}
            animate={{
              opacity: 1,
              width: "auto",
              transition: reduceMotion
                ? { duration: 0 }
                : { delay: 0.3, duration: 0.48, ease: [0.22, 1, 0.36, 1] },
            }}
            {...(reduceMotion
              ? {}
              : {
                  exit: {
                    opacity: 0,
                    width: 0,
                    transition: { duration: 0.28, ease: [0.4, 0, 1, 1] },
                  },
                })}
            className={cn(
              "og-realtime-mutes inline-flex shrink-0 items-center overflow-hidden",
              props.muteControlsClassName,
            )}
          >
            <motion.div
              className="inline-flex items-center gap-0.5 pr-1"
              initial={reduceMotion ? false : { x: 18, opacity: 0 }}
              animate={{
                x: 0,
                opacity: 1,
                transition: reduceMotion
                  ? { duration: 0 }
                  : {
                      delay: 0.32,
                      type: "spring",
                      stiffness: 320,
                      damping: 30,
                      mass: 0.8,
                    },
              }}
              {...(reduceMotion
                ? {}
                : {
                    exit: {
                      x: 14,
                      opacity: 0,
                      transition: { duration: 0.22, ease: [0.4, 0, 1, 1] },
                    },
                  })}
            >
              <RealtimeMuteButton
                muted={props.snapshot.inputMuted}
                kind="microphone"
                reduceMotion={reduceMotion === true}
                enterDelay={reduceMotion ? 0 : 0.34}
                onToggle={() => props.onSetInputMuted(!props.snapshot.inputMuted)}
              />
              {/* "Turn on" stands in for it while the call has muted the voice. */}
              {voiceQuiet ? null : (
                <RealtimeMuteButton
                  muted={props.snapshot.outputMuted}
                  kind="output"
                  reduceMotion={reduceMotion === true}
                  enterDelay={reduceMotion ? 0 : 0.4}
                  onToggle={() => props.onSetOutputMuted(!props.snapshot.outputMuted)}
                />
              )}
              {showVideo && cameraShareSupported() ? (
                <RealtimeVideoButton
                  kind="camera"
                  sharing={videoSource === "camera"}
                  failed={videoFailed}
                  reduceMotion={reduceMotion === true}
                  enterDelay={reduceMotion ? 0 : 0.46}
                  onToggle={() => toggleVideo("camera")}
                />
              ) : null}
              {showVideo && screenShareSupported() ? (
                <RealtimeVideoButton
                  kind="screen"
                  sharing={videoSource === "screen"}
                  failed={videoFailed}
                  reduceMotion={reduceMotion === true}
                  enterDelay={reduceMotion ? 0 : 0.52}
                  onToggle={() => toggleVideo("screen")}
                />
              ) : null}
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>
      {modeOwned && showVideo && videoSource && videoTrack ? (
        <RealtimeVideoTile
          key={videoTrack.id}
          track={videoTrack}
          kind={videoSource}
          onStop={() => toggleVideo(videoSource)}
          onFlip={
            videoSource === "camera" && flipCamera && cameraCanFlip(videoTrack)
              ? () => void flipCamera().catch(() => setVideoFailed(true))
              : undefined
          }
        />
      ) : null}
      {showCameraDenied ? (
        // The call goes on with voice; say why the camera didn't start.
        <span
          role="status"
          data-realtime-attention=""
          data-testid="realtime-camera-denied"
          className="og-realtime-camera-denied mr-1.5 inline-flex min-w-0 items-center px-1 text-og-xs font-medium leading-tight text-og-status-waiting"
        >
          <span className="og-realtime-notice-text line-clamp-2 max-w-48 text-right">
            {t("realtime.realtimeControl.cameraNotAllowed")}
          </span>
        </span>
      ) : null}
      {busyText ? (
        // Why nothing happens yet, and about how long, in every layout. The
        // status region below reads the reason out once, without the time.
        <span
          data-realtime-attention=""
          data-testid="realtime-busy"
          title={status.label}
          className="mr-1.5 inline-flex min-w-0 items-center justify-end pl-2 text-right text-og-xs font-medium leading-tight text-og-status-waiting"
        >
          {/* Two lines, three on a phone. When a long text needs more, the
              reason gives up its last lines, never the time left. */}
          <span className="og-realtime-busy-text flex max-h-[2.5em] min-w-0 max-w-64 flex-col">
            <span className="og-realtime-busy-reason min-h-[1.25em] truncate">
              {busyText.reason}
            </span>{" "}
            <span className="shrink-0">{busyText.action}</span>
          </span>
        </span>
      ) : null}
      {showReconnecting ? (
        // The status region below reads it out.
        <span
          data-realtime-attention=""
          data-testid="realtime-reconnecting"
          className="inline-flex min-w-0 items-center justify-end px-2.5 text-right text-og-xs font-medium leading-tight text-og-status-waiting"
        >
          <span className="truncate">{status.label}</span>
        </span>
      ) : null}
      {startFailed && !failureDismissed ? (
        <button
          type="button"
          data-realtime-attention=""
          data-testid="realtime-failure-reason"
          title={t("realtime.realtimeControl.dismiss")}
          aria-label={t("realtime.realtimeControl.dismissFailuretext", { failureText })}
          onClick={() => setFailureDismissed(true)}
          className="og-realtime-failure mr-1.5 inline-flex min-w-0 items-center gap-1 rounded-og-sm text-right text-og-xs leading-tight text-og-status-failed outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/45"
        >
          <span className="og-realtime-failure-label line-clamp-2 max-w-56">{failureText}</span>
          <XIcon className="size-3 shrink-0 opacity-70" aria-hidden />
        </button>
      ) : null}
      {audioBlocked ? (
        // The browser refused to play the voice's replies until the person
        // acts. Say so where they look, and let the same tap turn sound on.
        <button
          type="button"
          data-realtime-attention=""
          data-testid="realtime-audio-blocked"
          onClick={() => void props.onRetryAudibleOutput().catch(() => undefined)}
          className="og-realtime-audio-blocked mr-1.5 inline-flex min-w-0 items-center rounded-og-sm px-1 pointer-coarse:min-h-11 text-og-xs font-medium leading-tight text-og-status-waiting outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-og-accent/45"
        >
          <span className="og-realtime-notice-text line-clamp-2 max-w-40 text-right">
            {t("realtime.realtimeControl.tapToHearReplies")}
          </span>
        </button>
      ) : null}
      {voiceQuiet ? (
        // The status region below reads it out.
        <button
          type="button"
          data-realtime-attention=""
          data-testid="realtime-voice-quiet"
          onClick={() => props.onHearVoiceAgain?.()}
          className="og-realtime-voice-quiet mr-1.5 inline-flex min-w-0 flex-wrap items-center gap-x-1.5 rounded-og-sm px-1 pointer-coarse:min-h-11 text-left text-og-xs font-medium leading-tight text-og-fg-muted outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/45"
        >
          <span className="min-w-0 break-words sm:max-w-36">
            {t("realtime.realtimeControl.voiceQuiet")}
          </span>{" "}
          {/* Never cut: it takes a line of its own when the words fill the row. */}
          <span className="shrink-0 whitespace-nowrap text-og-fg underline underline-offset-2">
            {t("realtime.realtimeControl.voiceQuietTurnOn")}
          </span>
        </button>
      ) : null}
      {audioFlowIssue ? (
        // Say so where the person looks.
        <span
          data-realtime-attention=""
          data-testid="realtime-audio-flow-issue"
          title={status.detail}
          className="og-realtime-audio-flow mr-1.5 inline-flex min-w-0 items-center px-1 text-og-xs font-medium leading-tight text-og-status-waiting"
        >
          <span className="og-realtime-notice-text line-clamp-2 max-w-40 text-right">
            {status.label}
          </span>
        </span>
      ) : null}
      <div className="relative inline-flex shrink-0 items-center">
        <VoiceSettingsTip
          enabled={contextModelMenu && modelsKnown && status.phase === "idle" && !mainDisabled}
          label={mainLabel}
          hint={t("realtime.realtimeControl.voiceSettingsHint")}
          model={selectedModel.label}
        >
          <motion.button
            type="button"
            data-testid="realtime-primary-action"
            data-phase={status.phase}
            data-ends-call={endsCall ? "" : undefined}
            aria-label={mainLabel}
            aria-pressed={modeOwned}
            // The context-menu variant explains itself in a tooltip instead.
            title={
              contextModelMenu && modelsKnown && status.phase === "idle" && !mainDisabled
                ? undefined
                : mainLabel
            }
            disabled={mainDisabled}
            {...(reduceMotion ? {} : { whileTap: { scale: 0.92 } })}
            transition={{ type: "spring", stiffness: 520, damping: 30 }}
            onClick={() => {
              if (longPressRef.current.fired) {
                longPressRef.current.fired = false;
                return;
              }
              void runMainAction().catch(() => undefined);
            }}
            onPointerEnter={prepareStart}
            onFocus={prepareStart}
            {...(contextModelMenu
              ? {
                  // The settings are a menu of this button: say so, and open
                  // them from the keyboard too (Shift+F10 or the Menu key).
                  "aria-haspopup": "menu" as const,
                  "aria-expanded": pickerOpen,
                  "aria-keyshortcuts": "Shift+F10",
                  onKeyDown: (event: {
                    key: string;
                    shiftKey: boolean;
                    preventDefault: () => void;
                  }) => {
                    const opensMenu =
                      event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
                    if (!opensMenu || props.selectionDisabled) return;
                    event.preventDefault();
                    setPickerOpen(true);
                  },
                  onContextMenu: (event: { preventDefault: () => void }) => {
                    event.preventDefault();
                    if (!props.selectionDisabled) setPickerOpen(true);
                  },
                  onPointerDown: (event: { pointerType: string }) => {
                    if (event.pointerType !== "touch" || props.selectionDisabled) return;
                    cancelLongPress();
                    longPressRef.current.fired = false;
                    longPressRef.current.timer = window.setTimeout(() => {
                      longPressRef.current.fired = true;
                      setPickerOpen(true);
                    }, 500);
                  },
                  onPointerUp: cancelLongPress,
                  onPointerLeave: cancelLongPress,
                  onPointerCancel: cancelLongPress,
                }
              : {})}
            className={cn(
              // Match transcription mic: ghost icon when idle; filled only when live.
              // Public contract: coarse pointers keep a 44px target; split menu uses
              // left-only rounding at `sm+` where the chevron attaches.
              "og-realtime-primary relative inline-flex items-center justify-center outline-hidden",
              endsCall
                ? "h-8 gap-1.5 px-3 text-og-sm font-medium pointer-coarse:h-11 pointer-coarse:px-4"
                : "size-8 pointer-coarse:size-11",
              // In a call the button ends the round capsule and follows its curve.
              showAttachedModelMenu && !modeOwned ? "rounded-og-md" : "rounded-full",
              "transition-[background-color,border-color,color,box-shadow] duration-200 ease-og-out",
              "focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-og-accent/45",
              "disabled:cursor-not-allowed disabled:opacity-45",
              showAttachedModelMenu &&
                (desktopOnlyModelMenu
                  ? modeOwned
                    ? "sm:rounded-r-none"
                    : "sm:rounded-l-og-md sm:rounded-r-none"
                  : modeOwned
                    ? "rounded-r-none"
                    : "rounded-l-og-md rounded-r-none"),
              endsCall
                ? END_CALL_TONE
                : props.primary === true && status.phase === "idle"
                  ? "border border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover"
                  : voiceButtonTone(status.phase),
              props.primary === "when-empty" &&
                status.phase === "idle" &&
                "group-data-[og-composer-empty]/og-composer:border group-data-[og-composer-empty]/og-composer:border-og-primary-border group-data-[og-composer-empty]/og-composer:bg-og-primary group-data-[og-composer-empty]/og-composer:text-og-primary-fg group-data-[og-composer-empty]/og-composer:hover:bg-og-primary-hover",
            )}
          >
            <RealtimeActionGlyph
              phase={status.phase}
              endsCall={endsCall}
              reduceMotion={reduceMotion === true}
            />
            {/* The narrowest rows keep the red hang-up and its accessible name
                but drop the visible word, so the call never pushes Send out. */}
            {endsCall ? (
              <span aria-hidden className="og-realtime-end-label max-[359.98px]:hidden">
                {shownLabel}
              </span>
            ) : null}
          </motion.button>
        </VoiceSettingsTip>

        {showAttachedModelMenu || contextModelMenu ? (
          <DropdownMenu open={pickerOpen} onOpenChange={setPickerOpen}>
            <DropdownMenuTrigger asChild>
              {contextModelMenu ? (
                // Anchor only: the button above opens this menu.
                <span aria-hidden tabIndex={-1} className="pointer-events-none absolute inset-0" />
              ) : (
                <button
                  type="button"
                  aria-label={menuLabel}
                  title={
                    !settingsOnly && modelsKnown
                      ? t("realtime.realtimeControl.voiceModelLabel", {
                          label: selectedModel.label,
                        })
                      : menuLabel
                  }
                  disabled={props.selectionDisabled}
                  className={cn(
                    // Keep the split trigger compact on desktop while preserving a
                    // full 44px mobile target independent of pointer-media support.
                    "og-realtime-model-trigger inline-flex h-11 w-11 items-center justify-center outline-hidden sm:h-8 sm:w-6",
                    modeOwned ? "rounded-r-full" : "rounded-r-og-md",
                    "transition-[background-color,border-color,color] duration-200 ease-og-out",
                    "focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-og-accent/45",
                    desktopOnlyModelMenu && "hidden sm:inline-flex",
                    endsCall ? END_CALL_CHEVRON_TONE : voiceChevronTone(status.phase),
                  )}
                >
                  <ChevronDownIcon className="size-3" aria-hidden />
                </button>
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent
              // The context menu belongs to the voice button: it always grows
              // up from it, its right edge on the button's.
              side={contextModelMenu ? "top" : (props.menuSide ?? "top")}
              align="end"
              sideOffset={8}
              collisionPadding={12}
              className={cn(
                "og-realtime-menu flex max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] flex-col overflow-hidden",
                settingsOnly ? "w-60" : "w-72",
              )}
              style={
                settingsOnly
                  ? { maxWidth: "var(--radix-dropdown-menu-content-available-width)" }
                  : undefined
              }
              onCloseAutoFocus={settingsOnly ? undefined : (event) => event.preventDefault()}
            >
              {showLanguage ? (
                <RealtimeVoiceLanguageMenu model={selectedModel} codes={languages} />
              ) : null}
              {!settingsOnly && modelsKnown ? (
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  <RealtimeModelPickerMenu
                    models={models}
                    selectedModel={selectedModel}
                    provider={pickerProvider}
                    rootProvider={contextModelMenu ? selectedModel.provider : undefined}
                    direction={pickerDirection}
                    disabled={
                      props.selectionDisabled === true || props.snapshot.mode?.state === "active"
                    }
                    onProviderChange={(provider, direction) => {
                      setPickerDirection(direction);
                      setPickerProvider(provider);
                    }}
                    onSelect={(modelId) => {
                      props.onSelectModel?.(modelId);
                      setPickerOpen(false);
                    }}
                  />
                </div>
              ) : null}

              {(settingsOnly || status.phase !== "idle") &&
              // Say it once: the selected model's row already carries its reason.
              (settingsOnly ||
                !(
                  status.phase === "unavailable" &&
                  pickerProvider === selectedModel.provider &&
                  (selectedModel.unavailableReason === status.detail || !status.detail)
                )) ? (
                <>
                  {(settingsOnly ? showLanguage : modelsKnown) ? <DropdownMenuSeparator /> : null}
                  <div className="px-2.5 py-2" role="status" aria-live="polite">
                    <div className="flex items-center gap-2 text-og-sm font-medium text-og-fg">
                      <RealtimeStatusDot
                        phase={status.phase}
                        reduceMotion={reduceMotion === true}
                      />
                      {status.label}
                    </div>
                    {status.detail ? (
                      <p className="mt-1 text-og-xs leading-5 text-og-fg-subtle">{status.detail}</p>
                    ) : null}
                  </div>
                </>
              ) : null}

              {audioBlocked ? (
                <DropdownMenuItem
                  onSelect={() => void props.onRetryAudibleOutput().catch(() => undefined)}
                >
                  <Volume2Icon />
                  {t("realtime.realtimeControl.resumeAudio")}
                </DropdownMenuItem>
              ) : null}
              {retryConnection ? (
                <DropdownMenuItem onSelect={() => void props.onRetry().catch(() => undefined)}>
                  <RotateCcwIcon />
                  {t("realtime.realtimeControl.retryConnection")}
                </DropdownMenuItem>
              ) : null}
              {modeOwned && props.snapshot.status !== "lost_owner" ? (
                <DropdownMenuItem
                  variant="destructive"
                  disabled={props.snapshot.status === "stopping"}
                  onSelect={() => void props.onStop().catch(() => undefined)}
                >
                  <PhoneOffIcon />
                  {endsCall ? mainLabel : t("realtime.realtimeControl.endVoiceConversation")}
                </DropdownMenuItem>
              ) : null}

              {diagnosticsVisible ? <RealtimeDiagnosticsMenu snapshot={props.snapshot} /> : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {status.detail ? `${status.label}. ${status.detail}` : status.label}
      </span>
      {errorText && !busy ? (
        <span className="sr-only" role="alert">
          {errorText}
        </span>
      ) : null}
    </div>
  );
}
