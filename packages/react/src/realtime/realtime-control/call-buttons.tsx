import {
  MicIcon,
  MicOffIcon,
  MonitorUpIcon,
  VideoIcon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import { motion } from "motion/react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import type { RealtimeVisualPhase } from "./call-status";

export function RealtimeMuteButton(props: {
  muted: boolean;
  kind: "microphone" | "output";
  reduceMotion: boolean;
  enterDelay?: number | undefined;
  onToggle(): void;
}) {
  const t = useOpenGeniText();
  const microphone = props.kind === "microphone";
  const label = microphone
    ? props.muted
      ? t("realtime.realtimeControl.unmuteMicrophone")
      : t("realtime.realtimeControl.muteMicrophone")
    : props.muted
      ? t("realtime.realtimeControl.unmuteVoiceAudio")
      : t("realtime.realtimeControl.muteVoiceAudio");
  const Icon = microphone
    ? props.muted
      ? MicOffIcon
      : MicIcon
    : props.muted
      ? VolumeXIcon
      : Volume2Icon;

  return (
    <motion.button
      type="button"
      aria-label={label}
      aria-pressed={props.muted}
      title={label}
      initial={props.reduceMotion ? false : { scale: 0.72, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={{
        delay: props.enterDelay ?? 0,
        type: "spring",
        stiffness: 420,
        damping: 26,
        mass: 0.7,
      }}
      {...(props.reduceMotion ? {} : { whileTap: { scale: 0.92 } })}
      onClick={props.onToggle}
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-og-md outline-hidden",
        "transition-[background-color,border-color,color] duration-150 ease-og-out",
        "focus-visible:ring-2 focus-visible:ring-og-accent/45 pointer-coarse:size-11",
        props.muted
          ? "border border-og-accent/35 bg-og-accent-soft text-og-accent"
          : "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg",
      )}
    >
      <Icon className="size-3.5" aria-hidden />
    </motion.button>
  );
}

/** Share the camera or screen with the voice model during a call. */
/** How long the "camera not allowed" notice stays. */
export const CAMERA_DENIED_NOTICE_MS = 8_000;

/** The person (or the browser's settings) refused the camera. */
export function videoPermissionDenied(error: unknown): boolean {
  const name = typeof error === "object" && error !== null && "name" in error ? error.name : null;
  return name === "NotAllowedError" || name === "SecurityError";
}

/** A camera that reports which way it faces can usually be switched (phones, tablets). */
export function cameraCanFlip(track: MediaStreamTrack): boolean {
  const facing = track.getSettings?.().facingMode;
  return facing === "user" || facing === "environment";
}

export function RealtimeVideoButton(props: {
  kind: "camera" | "screen";
  sharing: boolean;
  failed: boolean;
  reduceMotion: boolean;
  enterDelay?: number | undefined;
  onToggle(): void;
}) {
  const t = useOpenGeniText();
  const camera = props.kind === "camera";
  const label = camera
    ? props.sharing
      ? t("realtime.realtimeControl.stopSharingCamera")
      : t("realtime.realtimeControl.shareCamera")
    : props.sharing
      ? t("realtime.realtimeControl.stopSharingScreen")
      : t("realtime.realtimeControl.shareScreen");
  const title =
    props.failed && !props.sharing ? t("realtime.realtimeControl.videoCouldNotStart") : label;
  const Icon = camera ? VideoIcon : MonitorUpIcon;
  return (
    <motion.button
      type="button"
      aria-label={label}
      aria-pressed={props.sharing}
      title={title}
      data-realtime-video={props.kind}
      initial={props.reduceMotion ? false : { scale: 0.72, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={{
        delay: props.enterDelay ?? 0,
        type: "spring",
        stiffness: 420,
        damping: 26,
        mass: 0.7,
      }}
      {...(props.reduceMotion ? {} : { whileTap: { scale: 0.92 } })}
      onClick={props.onToggle}
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-og-md outline-hidden",
        "transition-[background-color,border-color,color] duration-150 ease-og-out",
        "focus-visible:ring-2 focus-visible:ring-og-accent/45 pointer-coarse:size-11",
        props.sharing
          ? "border border-og-accent/35 bg-og-accent-soft text-og-accent"
          : "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg",
      )}
    >
      <Icon className="size-3.5" aria-hidden />
    </motion.button>
  );
}

export function voiceButtonTone(phase: RealtimeVisualPhase): string {
  if (phase === "listening" || phase === "speaking") {
    return "border border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover";
  }
  if (phase === "blocked" || phase === "error") {
    return "border border-og-status-waiting/35 bg-og-status-waiting/10 text-og-status-waiting hover:bg-og-status-waiting/15";
  }
  if (phase === "connecting" || phase === "reconnecting" || phase === "stopping") {
    return "border border-og-accent/35 bg-og-accent-soft text-og-accent";
  }
  // Idle: same ghost treatment as the composer transcription mic — no box.
  return "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg";
}

export function voiceChevronTone(phase: RealtimeVisualPhase): string {
  if (phase === "listening" || phase === "speaking") {
    return "border border-l-0 border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover";
  }
  if (phase === "blocked" || phase === "error") {
    return "border border-l-0 border-og-status-waiting/35 bg-og-status-waiting/10 text-og-status-waiting hover:bg-og-status-waiting/15";
  }
  if (phase === "connecting" || phase === "reconnecting" || phase === "stopping") {
    return "border border-l-0 border-og-accent/35 bg-og-accent-soft text-og-accent";
  }
  return "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg";
}
