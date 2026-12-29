import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";
import { AudioLinesIcon, CircleAlertIcon, LoaderCircleIcon, PhoneOffIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { isRegionRestricted } from "../../inference-region";
import { cn } from "../../lib/cn";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import type { MicrophoneAccess } from "../microphone-access";
import type { RealtimeLoadState } from "../session-realtime";
import { hostWordsOr, realtimeBusyRetryText } from "../microphone-failure-text";
import { realtimeRefusalLabel } from "./providers";

export type RealtimeVisualPhase =
  | "idle"
  | "checking"
  | "connecting"
  | "listening"
  | "speaking"
  | "reconnecting"
  | "busy"
  | "blocked"
  | "unavailable"
  | "error"
  | "elsewhere"
  | "stopping";

export function statusContent(
  t: OpenGeniText,
  snapshot: SessionRealtimeControllerSnapshot,
  modelAvailable: boolean,
  canStart: boolean,
  admissionBlocker: string | null,
  unavailableCode: string | null,
  loadState: RealtimeLoadState,
  microphone: MicrophoneAccess,
  showPurchasePrompts: boolean,
  settingsOnly: boolean,
  errorText: string | null,
): { phase: RealtimeVisualPhase; label: string; detail: string } {
  // The same words through every wait and try, so they are read out once.
  const busy = realtimeBusyRetryText(t, snapshot);
  if (busy) return { phase: "busy", label: busy, detail: "" };
  if (snapshot.status === "active" && snapshot.voiceQuiet) {
    return {
      phase: "listening",
      label: t("realtime.realtimeControl.voiceQuiet"),
      detail: t("realtime.realtimeControl.voiceQuietDetail"),
    };
  }
  if (snapshot.audibleOutput === "blocked" && !snapshot.outputMuted) {
    return {
      phase: "blocked",
      label: t("realtime.realtimeControl.audioOutputBlocked"),
      detail: t("realtime.realtimeControl.resumeAudioToHearThe"),
    };
  }
  switch (snapshot.status) {
    case "starting":
      return {
        phase: "connecting",
        label: t("realtime.realtimeControl.connecting"),
        detail: t("realtime.realtimeControl.preparingYourMicrophoneAndLive"),
      };
    case "active":
      // Connected, yet silent on one side: say so instead of "Listening".
      if (snapshot.diagnostic?.kind === "no_input_audio" && !snapshot.inputMuted) {
        return {
          phase: "blocked",
          label: t("realtime.realtimeControl.noMicrophoneSound"),
          detail: t("realtime.realtimeControl.noMicrophoneSoundDetail"),
        };
      }
      if (snapshot.diagnostic?.kind === "output_silent" && !snapshot.outputMuted) {
        return {
          phase: "blocked",
          label: t("realtime.realtimeControl.replyNotPlayed"),
          detail: t("realtime.realtimeControl.replyNotPlayedDetail"),
        };
      }
      return snapshot.bridge?.speaking
        ? {
            phase: "speaking",
            label: t("realtime.realtimeControl.speaking"),
            detail: t("realtime.realtimeControl.interruptNaturallyWheneverYouWant"),
          }
        : {
            phase: "listening",
            label: t("realtime.realtimeControl.listening"),
            detail: t("realtime.realtimeControl.voiceAndTypedMessagesShare"),
          };
    case "stopping":
      return {
        phase: "stopping",
        label: t("realtime.realtimeControl.endingVoice"),
        detail: t("realtime.realtimeControl.savingTheRemainingConversationContext"),
      };
    case "recovering":
      return {
        phase: "reconnecting",
        label: t("realtime.realtimeControl.reconnecting"),
        detail: errorText ?? t("realtime.realtimeControl.keepingThisVoiceConversationConnected"),
      };
    case "lost_owner":
      return {
        phase: "elsewhere",
        label: t("realtime.realtimeControl.voiceActiveElsewhere"),
        detail: t("realtime.realtimeControl.returnToTheBrowserThat"),
      };
    case "error":
      if (snapshot.refusal) {
        return {
          phase: "unavailable",
          label:
            realtimeRefusalLabel(t, snapshot.refusal.code, showPurchasePrompts) ??
            t("realtime.realtimeControl.voiceUnavailable"),
          detail: settingsOnly
            ? (errorText ?? t("realtime.startFailure.voiceUnavailable"))
            : !showPurchasePrompts && snapshot.refusal.code === "insufficient_credits"
              ? t("realtime.sessionRealtime.thisVoiceModelIsUnavailable")
              : snapshot.failureCode
                ? (errorText ?? snapshot.refusal.message)
                : hostWordsOr(t, "realtime.startFailure.generic", snapshot.refusal.message),
        };
      }
      return {
        phase: "error",
        label: t("realtime.realtimeControl.voiceUnavailable"),
        detail: errorText ?? t("realtime.realtimeControl.theConnectionCouldNotBe"),
      };
    case "idle":
      if (microphone !== "unknown") {
        return {
          phase: "unavailable",
          label: t("realtime.realtimeControl.voiceUnavailable"),
          detail:
            microphone === "blocked"
              ? t("realtime.realtimeControl.microphoneCantBeUsedHere")
              : t("composerTranscriptionControl.microphoneAccessIsBlockedAllow"),
        };
      }
      // Until what voice needs has loaded, a blocker may be a placeholder (the
      // model list starts as Codex Live alone); don't present it as a task.
      if (loadState === "loading" && (!modelAvailable || (!canStart && admissionBlocker))) {
        return {
          phase: "checking",
          label: t("realtime.realtimeControl.checkingVoice"),
          detail: settingsOnly ? "" : t("realtime.realtimeControl.findingTheVoiceModelsYou"),
        };
      }
      if (loadState === "failed" && !modelAvailable) {
        return {
          phase: "unavailable",
          label: t("realtime.realtimeControl.voiceUnavailable"),
          detail: t("realtime.realtimeControl.voiceCouldNotLoad"),
        };
      }
      if (!modelAvailable) {
        const refusal = realtimeRefusalLabel(t, unavailableCode, showPurchasePrompts);
        if (settingsOnly) {
          return {
            phase: "unavailable",
            label: refusal ?? t("realtime.realtimeControl.voiceUnavailable"),
            detail: "",
          };
        }
        const detail = admissionBlocker ?? t("realtime.realtimeControl.chooseAnotherVoiceModel");
        return {
          phase: "unavailable",
          label: refusal ?? t("realtime.realtimeControl.voiceModelUnavailable"),
          // Say it once: "Not supported in EU" needs no second line.
          detail:
            refusal !== null && (detail === refusal || isRegionRestricted(detail)) ? "" : detail,
        };
      }
      if (!canStart && (admissionBlocker || settingsOnly)) {
        return {
          phase: "unavailable",
          label: t("realtime.realtimeControl.voiceUnavailable"),
          detail: settingsOnly ? "" : (admissionBlocker ?? ""),
        };
      }
      return {
        phase: "idle",
        label: t(
          settingsOnly
            ? "realtime.realtimeControl.voiceReady"
            : "realtime.realtimeControl.startVoice",
        ),
        detail: t("realtime.realtimeControl.talkLiveWithTheAgent"),
      };
  }
}

export function RealtimeComposerGlow(props: { phase: RealtimeVisualPhase; reduceMotion: boolean }) {
  const visible = [
    "connecting",
    "listening",
    "speaking",
    "reconnecting",
    "busy",
    "blocked",
    "error",
    "stopping",
  ].includes(props.phase);
  return (
    <AnimatePresence initial={false}>
      {visible ? (
        <motion.span
          aria-hidden
          key={props.phase}
          initial={{ opacity: 0 }}
          animate={
            props.reduceMotion
              ? { opacity: 0.48 }
              : props.phase === "speaking"
                ? { opacity: [0.42, 0.82, 0.52] }
                : props.phase === "listening"
                  ? { opacity: [0.34, 0.62, 0.42] }
                  : { opacity: [0.28, 0.58, 0.28] }
          }
          // Its own transition: the pulse repeats forever, and a fade-out that
          // inherited it would never finish, leaving the glow after the call.
          exit={{ opacity: 0, transition: { duration: props.reduceMotion ? 0.12 : 0.2 } }}
          transition={
            props.reduceMotion
              ? { duration: 0.12 }
              : {
                  duration: props.phase === "speaking" ? 1.15 : 2.1,
                  ease: "easeInOut",
                  repeat: Number.POSITIVE_INFINITY,
                }
          }
          className={cn(
            // The composer's own radius, so the glow lies on its border as one
            // ring rather than a second, differently rounded box.
            "pointer-events-none absolute -inset-px z-[1] rounded-og-composer ring-1 ring-inset shadow-og-glow",
            props.phase === "speaking"
              ? "ring-og-status-running/50"
              : props.phase === "blocked" || props.phase === "error" || props.phase === "busy"
                ? "ring-og-status-waiting/45"
                : "ring-og-accent/45",
          )}
        />
      ) : null}
    </AnimatePresence>
  );
}

export function RealtimeActionGlyph(props: {
  phase: RealtimeVisualPhase;
  endsCall: boolean;
  reduceMotion: boolean;
}) {
  // While reconnecting the button hangs up, and looks like it.
  if (
    ["connecting", "stopping"].includes(props.phase) ||
    (props.phase === "reconnecting" && !props.endsCall)
  ) {
    return <LoaderCircleIcon className="size-3.5 animate-og-spin" aria-hidden />;
  }
  if (props.endsCall) return <PhoneOffIcon className="size-3.5" aria-hidden />;
  if (
    props.phase === "blocked" ||
    props.phase === "error" ||
    props.phase === "elsewhere" ||
    props.phase === "unavailable"
  ) {
    return <CircleAlertIcon className="size-3.5" aria-hidden />;
  }
  return <AudioLinesIcon className="size-4" aria-hidden />;
}

/** Hanging up: the platform's red, never the primary fill Stop and Send use. */
export const END_CALL_TONE =
  "border border-transparent bg-og-danger-fill text-og-danger-fg hover:bg-og-danger-fill/90";

export const END_CALL_CHEVRON_TONE =
  "border border-l-0 border-transparent bg-og-danger-fill text-og-danger-fg hover:bg-og-danger-fill/90";

export function RealtimeStatusDot(props: { phase: RealtimeVisualPhase; reduceMotion: boolean }) {
  const live = props.phase === "listening" || props.phase === "speaking";
  return (
    <span className="relative inline-flex size-2 shrink-0" aria-hidden>
      {live && !props.reduceMotion ? (
        <motion.span
          className="absolute inset-0 rounded-full bg-og-status-running"
          animate={{ opacity: [0.45, 0], scale: [1, 2.2] }}
          transition={{
            duration: 1.4,
            ease: "easeOut",
            repeat: Number.POSITIVE_INFINITY,
          }}
        />
      ) : null}
      <span
        className={cn(
          "relative size-2 rounded-full",
          live
            ? "bg-og-status-running"
            : props.phase === "blocked" || props.phase === "error" || props.phase === "busy"
              ? "bg-og-status-waiting"
              : props.phase === "elsewhere" ||
                  props.phase === "unavailable" ||
                  props.phase === "checking"
                ? "bg-og-fg-subtle"
                : "bg-og-accent",
        )}
      />
    </span>
  );
}

/**
 * The call is recorded for the chat's agent: a small still red dot at the
 * start of the call's controls (its name for screen readers and on hover).
 * When uploads keep failing it turns amber and says so in words, since parts
 * of the call may then be missing from the recording. While the recording is
 * starting the caller's voice is already being kept, so it shows as recording.
 */
export function RealtimeRecordingMark(props: { state: "starting" | "recording" | "interrupted" }) {
  const t = useOpenGeniText();
  const interrupted = props.state === "interrupted";
  const label = interrupted
    ? t("realtime.realtimeControl.recordingInterrupted")
    : t("realtime.realtimeControl.recording");
  const hint = interrupted
    ? t("realtime.realtimeControl.recordingInterruptedHint")
    : t("realtime.realtimeControl.recordingHint");
  return (
    <span
      role="status"
      title={hint}
      data-testid="realtime-recording"
      data-recording-state={props.state}
      className={cn(
        "og-realtime-recording inline-flex shrink-0 items-center gap-1 pl-2 pr-0.5 text-og-xs font-medium leading-tight",
        interrupted ? "text-og-status-waiting" : "text-og-fg-muted",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          interrupted ? "bg-og-status-waiting" : "bg-og-status-failed",
        )}
      />
      {interrupted ? (
        <span className="max-w-32 truncate">{label}</span>
      ) : (
        <span className="sr-only">{label}</span>
      )}
    </span>
  );
}
