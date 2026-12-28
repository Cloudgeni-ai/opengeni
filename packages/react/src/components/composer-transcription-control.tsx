import {
  COMPOSER_VOICE_INPUT_START_EVENT,
  composerVoiceEventScope,
} from "../composer-voice-events";
import type { ChatClient } from "@opengeni/sdk";
import type {
  ClientVoiceInputConfig,
  OpenGeniClient,
  TranscriptionAdapter,
  WorkspaceTranscriptionPolicy,
} from "@opengeni/sdk";
import {
  CheckIcon,
  ClipboardPasteIcon,
  LoaderCircleIcon,
  MicIcon,
  MicOffIcon,
  RefreshCwIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
} from "react";
import { cn } from "../lib/cn";
import { useComposerFooterSignal } from "../lib/composer-footer-signals";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { useVoiceInput, type VoiceInputRecordingsClient } from "../hooks/use-voice-input";
import type { RecorderPlatform } from "@opengeni/sdk/recordings";
import type { VoiceRecordingStore } from "../voice-recording-store";
import { useChatComposer } from "./composer/context";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { ShimmerText } from "../timeline/shimmer-text";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";

// AnimatePresence's popLayout measures its children through a ref, so Tip
// hands it on to the control it wraps.
const Tip = /* @__PURE__ */ forwardRef<HTMLButtonElement, { tip: string; children: ReactElement }>(
  function Tip({ tip, children }, ref) {
    return (
      <Tooltip>
        <TooltipTrigger ref={ref} asChild>
          {children}
        </TooltipTrigger>
        <TooltipContent side="top">{tip}</TooltipContent>
      </Tooltip>
    );
  },
);

export type ComposerTranscriptionMessages = {
  start: string;
  /** Name of the button that finishes a dictation and puts its text in the box (nothing is sent). */
  stop: string;
  /** Visible label of that button. */
  done?: string | undefined;
  cancel: string;
  retry: string;
  /** Transcribe a recording that was stopped without transcribing or recovered. */
  transcribeSaved: string;
  /** Shown near the automatic stop; `{seconds}` is replaced. */
  timeRemaining: string;
  pauseRetrying: string;
  requestingPermission: string;
  recording: string;
  saving: string;
  transcribing: string;
  /** While saving: storage can't be reached, short enough for the strip. */
  storageUnreachable?: string | undefined;
  /** The same, said in full: the dictation is kept on this device and sent later. */
  storageUnreachableKept?: string | undefined;
  retrying: string;
  recovered: string;
  recoveredTranscript: string;
  insertRecoveredTranscript: string;
  discardRecovered: string;
  unavailableDisabled: string;
  unavailable: string;
  errorPermissionDenied: string;
  errorNotSupported: string;
  errorUnavailable: string;
  errorInsufficientCredits: string;
  errorAllowanceExhausted: string;
  errorPolicyBlocked: string;
  /** The workspace is EU-only and voice input has no EU route here. */
  errorRegionRestricted: string;
  errorTooLarge: string;
  errorInvalidAudio: string;
  errorStorageUnavailable: string;
  errorProviderQuotaExceeded: string;
  errorRetryable: string;
  errorHandoffUncertain: string;
  /** The microphone sent no sound at all, so nothing could be heard. */
  errorNoSound: string;
  /** The microphone worked, but no words were heard in what it recorded. */
  errorNoSpeech: string;
  /** Recording ended by itself; what was heard before that is inserted. */
  errorCutShort: string;
  /** While recording: the microphone sends no sound at all. */
  microphoneSilent: string;
  errorUnknown: string;
};

const defaultMessages = (t: OpenGeniText): ComposerTranscriptionMessages => ({
  start: t("composerTranscriptionControl.startVoiceInput"),
  stop: t("composerTranscriptionControl.stopAndTranscribe"),
  done: t("composerTranscriptionControl.done"),
  cancel: t("composerTranscriptionControl.discardDictation"),
  retry: t("composerTranscriptionControl.retryVoiceInput"),
  transcribeSaved: t("composerTranscriptionControl.transcribeSavedRecording"),
  timeRemaining: t("composerTranscriptionControl.stopsAndTranscribesInSeconds", {
    seconds: "{seconds}",
  }),
  pauseRetrying: t("composerTranscriptionControl.pauseAutomaticRetry"),
  requestingPermission: t("composerTranscriptionControl.requestingMicrophone"),
  recording: t("composerTranscriptionControl.recordingPressEscapeToDiscard"),
  saving: t("composerTranscriptionControl.savingAudioLocally"),
  transcribing: t("composerTranscriptionControl.transcribing"),
  storageUnreachable: t("composerTranscriptionControl.storageUnreachable"),
  storageUnreachableKept: t("composerTranscriptionControl.storageUnreachableKept"),
  retrying: t("composerTranscriptionControl.savedRetryingTranscription"),
  recovered: t("composerTranscriptionControl.recordingSavedOnThisDevice"),
  recoveredTranscript: t("composerTranscriptionControl.transcriptSavedInsertItInto"),
  insertRecoveredTranscript: t("composerTranscriptionControl.insertSavedTranscript"),
  discardRecovered: t("composerTranscriptionControl.discardSavedRecording"),
  unavailableDisabled: t("composerTranscriptionControl.voiceInputIsUnavailableWhile"),
  unavailable: t("composerTranscriptionControl.voiceInputIsUnavailableFor"),
  errorPermissionDenied: t("composerTranscriptionControl.microphoneAccessIsBlockedAllow"),
  errorNotSupported: t("composerTranscriptionControl.voiceInputIsNotSupported"),
  errorUnavailable: t("composerTranscriptionControl.voiceInputIsNotConfigured"),
  errorInsufficientCredits: t("composerTranscriptionControl.voiceInputNeedsCreditsRecording"),
  errorAllowanceExhausted: t("composerTranscriptionControl.usageLimitReachedRecordingSaved"),
  errorPolicyBlocked: t("composerTranscriptionControl.voiceInputIsnTAllowed"),
  errorRegionRestricted: t("inferenceRegion.notSupportedInEu"),
  errorTooLarge: t("composerTranscriptionControl.recordingIsTooLargeTry"),
  errorInvalidAudio: t("composerTranscriptionControl.theRecordingCouldNotBe"),
  errorStorageUnavailable: t("composerTranscriptionControl.voiceInputStoppedBecauseAudio"),
  errorProviderQuotaExceeded: t("composerTranscriptionControl.speechServiceOutOfCredit"),
  errorRetryable: t("composerTranscriptionControl.savedTranscriptionFailedRetryWhen"),
  errorHandoffUncertain: t("composerTranscriptionControl.transcriptSavedCheckYourDraft"),
  errorNoSound: t("composerTranscriptionControl.noSoundFromMicrophone"),
  errorNoSpeech: t("composerTranscriptionControl.noSpeechHeard"),
  errorCutShort: t("composerTranscriptionControl.recordingCutShort"),
  microphoneSilent: t("composerTranscriptionControl.microphoneSendsNoSound"),
  errorUnknown: t("composerTranscriptionControl.voiceInputCouldNotStart"),
});

export type ComposerTranscriptionControlProps = {
  /** The SDK client. With `requestJson`, dictations are kept as recordings until heard. */
  client?:
    | (Pick<ChatClient<OpenGeniClient>, "transcribeAudio"> &
        Partial<Pick<ChatClient<OpenGeniClient>, "requestJson">>)
    | null
    | undefined;
  /** A recordings client, such as a host proxy. Built from `client` otherwise. */
  recordings?: Partial<VoiceInputRecordingsClient> | undefined;
  /** How this device records; the browser's by default. */
  platform?: RecorderPlatform | undefined;
  workspaceId?: string | undefined;
  /** The chat the text goes into; its agent can then listen to the dictation. */
  sessionId?: string | undefined;
  capability?: ClientVoiceInputConfig | null | undefined;
  workspaceEnabled?: boolean | undefined;
  /** The language spoken ("nb", "en"); omitted or null detects it. */
  language?: string | null | undefined;
  /**
   * Asked before each new dictation takes the microphone, such as a host's
   * consent prompt. Resolving false keeps the microphone off.
   */
  beforeStart?: (() => boolean | Promise<boolean>) | undefined;
  /** @deprecated Native MediaRecorder input no longer uses host adapters. */
  adapter?: TranscriptionAdapter | null | undefined;
  /** @deprecated Native MediaRecorder input no longer uses host policies. */
  policy?: WorkspaceTranscriptionPolicy | undefined;
  /** @deprecated Native input uses the server capability duration limit. */
  lifecycleTimeouts?: unknown;
  /** @deprecated Native input does not expose provider diagnostics. */
  onDiagnostic?: unknown;
  messages?: Partial<ComposerTranscriptionMessages> | undefined;
  className?: string | undefined;
  /** @deprecated Dictations are kept by the shared recording store; ignored. */
  createRecordingStore?: (() => VoiceRecordingStore) | undefined;
  /** @deprecated Recordings are claimed with Web Locks; ignored. */
  createOwnerId?: (() => string) | undefined;
  /** Hide while realtime voice owns the mic — collapses with a layout-friendly exit. */
  suppressed?: boolean | undefined;
};

const WAVEFORM_BARS = 18;

/** What a host can set on the stock composer microphone. */
export type ComposerVoiceInputOptions = Pick<
  ComposerTranscriptionControlProps,
  "language" | "beforeStart"
>;

/** One provider-neutral microphone control for the nearest editable composer. */
export function ComposerTranscriptionControl({
  client = null,
  workspaceId = "",
  sessionId,
  capability = null,
  workspaceEnabled = false,
  language = null,
  beforeStart,
  messages: overrides,
  className,
  recordings,
  platform,
  suppressed = false,
}: ComposerTranscriptionControlProps) {
  const t = useOpenGeniText();
  const composer = useChatComposer();
  const showPurchasePrompts = useShowPurchasePrompts();
  const messages = {
    ...defaultMessages(t),
    ...overrides,
    ...(!showPurchasePrompts && {
      errorInsufficientCredits: t("composerTranscriptionControl.voiceInputNoCreditsRecordingSaved"),
    }),
  };
  // Where the click that started this dictation happened: other voice
  // controls there let go of the microphone once the dictation may start.
  const startScope = useRef<EventTarget | null>(null);
  const hostGate = useRef(beforeStart);
  hostGate.current = beforeStart;
  const gate = useCallback(async () => {
    if (hostGate.current && !(await hostGate.current())) return false;
    startScope.current?.dispatchEvent(new Event(COMPOSER_VOICE_INPUT_START_EVENT));
    return true;
  }, []);
  const transcription = useVoiceInput({
    client,
    workspaceId,
    sessionId,
    capability,
    enabled: workspaceEnabled && !suppressed,
    value: composer.value,
    setValue: composer.setValue,
    onTaken: composer.addDictation,
    focusInput: composer.focusInput,
    disabled: composer.disabled,
    language,
    beforeStart: gate,
    recordings,
    platform,
  });
  const { status } = transcription;
  const retrying = status === "retrying";
  const capturing = status === "requesting-permission" || status === "recording";

  const setAsideTranscription = transcription.setAside;
  const discardTranscription = transcription.discard;
  const hasRecoverableRecording = transcription.hasRecoverableRecording;
  useEffect(() => {
    if (!suppressed) return;
    if (status === "recording" || status === "requesting-permission") {
      // Live voice took over: what was said so far stays saved to insert later.
      setAsideTranscription();
    } else if (status === "error" && !hasRecoverableRecording) {
      // Live voice took over: a stale start error (nothing saved) would only
      // duplicate whatever live voice reports next to it.
      void discardTranscription();
    }
  }, [setAsideTranscription, discardTranscription, hasRecoverableRecording, status, suppressed]);
  const active = capturing || status === "saving" || status === "transcribing";
  const recoverable =
    transcription.hasRecoverableRecording &&
    (retrying || status === "recovered" || status === "transcript-ready" || status === "error");
  const savedTranscript = status === "transcript-ready" && transcription.savedTranscript !== null;
  // Saving waits on storage this device can't reach: the speech stays here, and the strip says so.
  const storageUnreachable = transcription.storageUnreachable;
  const storageUnreachableShort =
    messages.storageUnreachable ?? t("composerTranscriptionControl.storageUnreachable");
  const storageUnreachableKept =
    messages.storageUnreachableKept ?? t("composerTranscriptionControl.storageUnreachableKept");
  const unavailableMessage = composer.disabled
    ? messages.unavailableDisabled
    : !capability?.available || !workspaceEnabled
      ? messages.unavailable
      : !transcription.available
        ? messages.errorStorageUnavailable
        : null;
  const idleLabel = unavailableMessage ?? (status === "error" ? messages.retry : messages.start);
  const errorMessage = transcription.error
    ? transcriptionErrorMessage(transcription.error, messages)
    : null;
  const announcement =
    status === "requesting-permission"
      ? messages.requestingPermission
      : status === "recording"
        ? transcription.microphoneSilent
          ? messages.microphoneSilent
          : messages.recording
        : storageUnreachable
          ? storageUnreachableKept
          : status === "saving"
            ? messages.saving
            : status === "transcribing"
              ? messages.transcribing
              : retrying
                ? messages.retrying
                : status === "recovered"
                  ? messages.recovered
                  : status === "transcript-ready"
                    ? messages.recoveredTranscript
                    : status === "error"
                      ? (errorMessage ?? messages.errorUnknown)
                      : unavailableMessage;

  const recoveredLabel = savedTranscript
    ? (errorMessage ?? messages.recoveredTranscript)
    : retrying
      ? messages.retrying
      : status === "error"
        ? (errorMessage ?? messages.errorRetryable)
        : messages.recovered;

  function start(event: MouseEvent<HTMLButtonElement>) {
    if (unavailableMessage) {
      event.preventDefault();
      return;
    }
    startScope.current = composerVoiceEventScope(event.currentTarget) ?? null;
    void transcription.start();
  }

  const needsAttention = !capturing && (recoverable || (status === "error" && !!errorMessage));
  // Recording or transcribing, dictation owns the footer row (see the
  // stylesheet): nothing else there, Stop included, can be mistaken for it.
  useComposerFooterSignal("transcription-capturing", !suppressed && active);
  useComposerFooterSignal("transcription-attention", !suppressed && needsAttention);

  return (
    <AnimatePresence initial={false}>
      {suppressed ? null : (
        <motion.span
          key="composer-dictate"
          initial={{ opacity: 0, width: 0 }}
          animate={{ opacity: 1, width: "auto" }}
          exit={{ opacity: 0, width: 0 }}
          transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
          className={cn(
            "inline-flex min-w-0 overflow-hidden",
            // Recording or transcribing, it fills the footer row it owns.
            active && "flex-1",
            className,
          )}
          data-transcription-status={status}
          data-transcription-capturing={active ? "" : undefined}
          data-transcription-attention={needsAttention ? "" : undefined}
        >
          <span className={cn("inline-flex min-w-0 items-center gap-1.5", active && "flex-1")}>
            <AnimatePresence mode="popLayout" initial={false}>
              {recoverable ? (
                <motion.span
                  key="recovered"
                  initial={{ opacity: 0, scale: 0.96 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.96 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                  className={cn(
                    "inline-flex h-8 min-w-0 items-center gap-1 rounded-og-md border border-og-border/80",
                    "bg-og-surface-2/70 pl-2 pr-1 pointer-coarse:h-11",
                  )}
                >
                  <span
                    title={recoveredLabel}
                    className="og-transcription-recovered-label max-w-56 line-clamp-2 text-og-xs leading-tight text-og-fg-muted max-sm:max-w-32"
                  >
                    {recoveredLabel}
                  </span>
                  <Tip
                    tip={
                      savedTranscript
                        ? messages.insertRecoveredTranscript
                        : retrying
                          ? messages.pauseRetrying
                          : status === "recovered"
                            ? messages.transcribeSaved
                            : messages.retry
                    }
                  >
                    <button
                      type="button"
                      disabled={composer.disabled && !retrying}
                      onClick={() =>
                        savedTranscript
                          ? void transcription.insertSavedTranscript()
                          : retrying
                            ? transcription.setAside()
                            : transcription.retry()
                      }
                      aria-label={
                        savedTranscript
                          ? messages.insertRecoveredTranscript
                          : retrying
                            ? messages.pauseRetrying
                            : status === "recovered"
                              ? messages.transcribeSaved
                              : messages.retry
                      }
                      className={cn(
                        "inline-flex size-7 shrink-0 items-center justify-center rounded-og-sm",
                        "border border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover transition-colors duration-150 motion-reduce:transition-none",
                        "disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-11",
                      )}
                    >
                      {savedTranscript ? (
                        <ClipboardPasteIcon className="size-3.5" />
                      ) : retrying ? (
                        <SquareIcon className="size-3.5" />
                      ) : (
                        <RefreshCwIcon className="size-3.5" />
                      )}
                    </button>
                  </Tip>
                  <Tip tip={messages.discardRecovered}>
                    <button
                      type="button"
                      disabled={composer.disabled}
                      onClick={() => void transcription.discard()}
                      aria-label={messages.discardRecovered}
                      className={cn(
                        "inline-flex size-7 shrink-0 items-center justify-center rounded-og-sm",
                        "text-og-fg-muted transition-colors duration-150 motion-reduce:transition-none",
                        "hover:bg-og-surface-3 hover:text-og-status-failed disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-11",
                      )}
                    >
                      <Trash2Icon className="size-3.5" />
                    </button>
                  </Tip>
                </motion.span>
              ) : active ? (
                // While it records or transcribes, dictation owns the whole
                // footer row: × at the start, the live waveform and clock
                // filling the middle, Done at the end. One element through
                // recording and transcribing, so the waveform stays in place.
                <motion.span
                  key="dictation"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                  data-og-dictation-strip=""
                  className="flex h-8 min-w-0 flex-1 items-center gap-1.5 pointer-coarse:h-11"
                >
                  {status === "recording" ? (
                    <Tip tip={messages.cancel}>
                      <button
                        type="button"
                        onClick={() => transcription.cancel()}
                        aria-label={messages.cancel}
                        className={cn(
                          "inline-flex size-8 shrink-0 items-center justify-center rounded-full pointer-coarse:size-11",
                          "text-og-fg-muted transition-colors duration-150 motion-reduce:transition-none",
                          "hover:bg-og-surface-2 hover:text-og-fg",
                        )}
                      >
                        <XIcon className="size-4" />
                      </button>
                    </Tip>
                  ) : (
                    <span
                      aria-hidden
                      className="inline-flex size-8 shrink-0 items-center justify-center pointer-coarse:size-11"
                    >
                      <LoaderCircleIcon className="size-4 text-og-fg-subtle animate-og-spin motion-reduce:animate-none" />
                    </span>
                  )}
                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                    {status === "recording" && transcription.microphoneSilent ? (
                      <span
                        title={messages.microphoneSilent}
                        className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-og-status-waiting"
                      >
                        <MicOffIcon className="size-3.5 shrink-0" aria-hidden />
                        <span className="truncate text-og-xs">{messages.microphoneSilent}</span>
                      </span>
                    ) : status === "requesting-permission" ? (
                      <span className="min-w-0 flex-1 truncate text-og-xs text-og-fg-muted">
                        {messages.requestingPermission}
                      </span>
                    ) : (
                      <VoiceWaveform
                        stream={status === "recording" ? transcription.stream : null}
                        mode={status === "recording" ? "recording" : "transcribing"}
                      />
                    )}
                    {status === "recording" && transcription.recordingStartedAt !== null ? (
                      <span className="inline-flex shrink-0 items-center gap-1.5">
                        <span
                          aria-hidden
                          className="size-1.5 shrink-0 rounded-full bg-og-status-failed animate-og-pulse motion-reduce:animate-none"
                        />
                        <RecordingClock
                          startedAt={transcription.recordingStartedAt}
                          maxSeconds={transcription.maxRecordingSeconds}
                          remainingLabel={messages.timeRemaining}
                        />
                      </span>
                    ) : null}
                  </span>
                  {status === "recording" ? (
                    <Tip tip={messages.stop}>
                      {/* Finishing a dictation only puts its text in the box: a
                          labelled check, never a square that reads as Stop. */}
                      <button
                        type="button"
                        data-og-dictation-done=""
                        onClick={() => transcription.stop()}
                        aria-label={messages.stop}
                        // A whole touch target on coarse pointers; the visible
                        // pill keeps the row's button height.
                        className="group/og-dictation-done inline-flex h-8 shrink-0 items-center outline-hidden pointer-coarse:h-11"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "inline-flex h-8 items-center gap-1 rounded-full pl-2.5 pr-3",
                            "bg-og-accent text-og-xs font-medium text-og-accent-fg group-hover/og-dictation-done:bg-og-accent/85",
                            "group-focus-visible/og-dictation-done:ring-2 group-focus-visible/og-dictation-done:ring-og-accent/45",
                            "transition-colors duration-150 motion-reduce:transition-none",
                          )}
                        >
                          <CheckIcon className="size-3.5" strokeWidth={2.5} />
                          <span>{messages.done ?? t("composerTranscriptionControl.done")}</span>
                        </span>
                      </button>
                    </Tip>
                  ) : storageUnreachable ? (
                    <span
                      data-og-dictation-storage-unreachable=""
                      title={storageUnreachableKept}
                      className="min-w-0 truncate px-2 text-og-xs font-medium text-og-status-waiting"
                    >
                      {storageUnreachableShort}
                    </span>
                  ) : status === "transcribing" || status === "saving" ? (
                    <ShimmerText className="shrink-0 px-2 text-og-xs font-medium whitespace-nowrap">
                      {status === "saving" ? messages.saving : messages.transcribing}
                    </ShimmerText>
                  ) : null}
                </motion.span>
              ) : (
                <Tip key="idle" tip={idleLabel}>
                  <motion.button
                    type="button"
                    data-og-composer-dictate
                    initial={{ opacity: 0, scale: 0.96 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.96 }}
                    transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                    onClick={start}
                    aria-label={idleLabel}
                    aria-pressed={false}
                    aria-disabled={unavailableMessage !== null}
                    className={cn(
                      "inline-flex size-8 shrink-0 items-center justify-center rounded-full pointer-coarse:size-11",
                      "text-og-fg-muted transition-colors duration-150 motion-reduce:transition-none",
                      unavailableMessage
                        ? "cursor-not-allowed opacity-45"
                        : "hover:bg-og-surface-2 hover:text-og-fg",
                    )}
                  >
                    <MicIcon className="size-4" />
                  </motion.button>
                </Tip>
              )}
            </AnimatePresence>
            {status === "error" && errorMessage && !recoverable ? (
              // Nothing is saved in this state, so dismissing loses no speech.
              <button
                type="button"
                title={errorMessage}
                aria-label={t("composerTranscriptionControl.dismissErrormessage", { errorMessage })}
                onClick={() => void transcription.discard()}
                className={cn(
                  "inline-flex min-w-0 items-center gap-1 rounded-og-sm text-left outline-hidden",
                  "text-og-status-failed focus-visible:ring-2 focus-visible:ring-og-accent/45",
                )}
              >
                <span className="og-transcription-error-label max-w-56 line-clamp-2 text-og-xs leading-tight max-sm:max-w-32">
                  {errorMessage}
                </span>
                <XIcon className="size-3 shrink-0 opacity-70" aria-hidden />
              </button>
            ) : null}
            <span
              className="sr-only"
              role={status === "error" ? "alert" : "status"}
              aria-live="polite"
            >
              {announcement}
            </span>
          </span>
        </motion.span>
      )}
    </AnimatePresence>
  );
}

/** Elapsed dictation time; warns before the automatic stop-and-transcribe. */
function RecordingClock({
  startedAt,
  maxSeconds,
  remainingLabel,
}: {
  startedAt: number;
  maxSeconds: number | null;
  remainingLabel: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1_000));
  const remaining = maxSeconds === null ? null : Math.max(0, maxSeconds - elapsed);
  const warn = remaining !== null && remaining <= 15;
  const label = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  return (
    <span
      data-recording-clock
      title={warn ? remainingLabel.replace("{seconds}", String(remaining)) : undefined}
      className={cn(
        "min-w-[2.25rem] text-right text-og-xs tabular-nums",
        warn ? "font-medium text-og-status-failed" : "text-og-fg-muted",
      )}
    >
      {label}
      {warn ? (
        <span className="sr-only">{remainingLabel.replace("{seconds}", String(remaining))}</span>
      ) : null}
    </span>
  );
}

/** One bar every 4 px (2 px bar, 2 px gap) across the width it is given. */
const WAVEFORM_PITCH_PX = 4;
/** How often the live waveform takes a new level, so it scrolls at a calm pace. */
const WAVEFORM_SAMPLE_MS = 70;
const WAVEFORM_MAX_BARS = 160;

/**
 * The dictation's level over time, newest at the right, scrolling left as the
 * person speaks and filling whatever width the row gives it. Before any sound
 * (and where the browser can't read levels) the bars rest as a quiet dotted
 * line. Transcribing, it holds what was recorded, faded.
 */
function VoiceWaveform({
  stream,
  mode,
}: {
  stream: MediaStream | null;
  mode: "recording" | "transcribing";
}) {
  const [element, setElement] = useState<HTMLSpanElement | null>(null);
  const [bars, setBars] = useState(WAVEFORM_BARS);
  const [history, setHistory] = useState<number[]>([]);
  const [live, setLive] = useState(false);
  // No level to read (no Web Audio): the bars breathe instead of drawing it.
  const [unsupported, setUnsupported] = useState(false);

  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      if (width > 0) {
        setBars(
          Math.min(WAVEFORM_MAX_BARS, Math.max(8, Math.floor((width + 2) / WAVEFORM_PITCH_PX))),
        );
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  useEffect(() => {
    // Transcribing keeps what was recorded on screen, still.
    if (!stream || mode !== "recording") {
      setLive(false);
      return;
    }

    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      setUnsupported(true);
      return;
    }

    let cancelled = false;
    let frame = 0;
    let context: AudioContext | null = null;

    try {
      context = new AudioCtx();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      let peak = 0;
      let lastSample = 0;

      const tick = (now: number) => {
        if (cancelled) return;
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) {
          const centred = (sample - 128) / 128;
          sum += centred * centred;
        }
        // The loudest moment since the last bar, so short syllables show.
        peak = Math.max(peak, Math.sqrt(sum / samples.length));
        if (now - lastSample >= WAVEFORM_SAMPLE_MS) {
          lastSample = now;
          const level = Math.min(1, Math.pow(peak * 4, 0.75));
          peak = 0;
          setHistory((current) => [...current.slice(-(WAVEFORM_MAX_BARS - 1)), level]);
          setLive(true);
        }
        frame = requestAnimationFrame(tick);
      };

      void context.resume().then(() => {
        if (!cancelled) frame = requestAnimationFrame(tick);
      });
    } catch {
      setLive(false);
      setUnsupported(true);
    }

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      void context?.close();
    };
  }, [stream, mode]);

  const shown = history.slice(-bars);
  const resting = bars - shown.length;
  const moving = mode === "recording" && unsupported && history.length === 0;
  return (
    <span
      ref={setElement}
      aria-hidden
      data-voice-waveform={live ? "live" : "fallback"}
      className={cn(
        "flex h-5 min-w-0 flex-1 items-center justify-end gap-0.5 overflow-hidden",
        mode === "transcribing" && "opacity-40",
      )}
    >
      {Array.from({ length: bars }, (_, index) => {
        const level = index < resting ? null : (shown[index - resting] ?? 0);
        return (
          <span
            // Fixed slots: the waveform scrolls by shifting levels, not keys.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className={cn(
              "w-0.5 shrink-0 rounded-full origin-center",
              level === null ? "bg-og-fg-subtle/45" : "bg-og-fg-muted",
              moving && "animate-og-waveform motion-reduce:animate-none",
            )}
            style={{
              height:
                level === null
                  ? moving
                    ? "12px"
                    : "2px"
                  : `${Math.max(2, Math.round(level * 20))}px`,
              animationDelay: moving ? `${(index % 9) * 0.07}s` : undefined,
            }}
          />
        );
      })}
    </span>
  );
}

/** What went wrong with a dictation, in words: `code` is `useVoiceInput`'s error. */
export function voiceInputErrorText(
  t: OpenGeniText,
  code: string,
  showPurchasePrompts: boolean,
): string {
  return code === "insufficient_credits" && !showPurchasePrompts
    ? t("composerTranscriptionControl.voiceInputNoCreditsRecordingSaved")
    : transcriptionErrorMessage(code, defaultMessages(t));
}

function transcriptionErrorMessage(code: string, messages: ComposerTranscriptionMessages): string {
  switch (code) {
    case "insufficient_credits":
      return messages.errorInsufficientCredits;
    case "allowance_exhausted":
    case "monthly_model_cost_limit":
      return messages.errorAllowanceExhausted;
    case "policy_blocked":
      return messages.errorPolicyBlocked;
    case "region_restricted":
      return messages.errorRegionRestricted;
    case "permission_denied":
      return messages.errorPermissionDenied;
    case "not_supported":
      return messages.errorNotSupported;
    case "unavailable":
      return messages.errorUnavailable;
    case "too_large":
      return messages.errorTooLarge;
    case "invalid_audio":
      return messages.errorInvalidAudio;
    case "storage_unavailable":
      return messages.errorStorageUnavailable;
    case "provider_quota_exceeded":
      return messages.errorProviderQuotaExceeded;
    case "network":
    case "provider":
    case "timeout":
      return messages.errorRetryable;
    case "handoff_uncertain":
      return messages.errorHandoffUncertain;
    case "no_sound":
      return messages.errorNoSound;
    case "no_speech":
      return messages.errorNoSpeech;
    case "recording_cut_short":
      return messages.errorCutShort;
    case "unknown":
      return messages.errorUnknown;
    default:
      return messages.errorUnknown;
  }
}
