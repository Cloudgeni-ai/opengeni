import {
  codexRealtimeFailureCode,
  type CodexRealtimeFailureCode,
  type CodexRealtimeMicrophoneErrorCode,
  type SessionRealtimeControllerSnapshot,
} from "@opengeni/sdk/realtime";
import { type OpenGeniText } from "../messages/runtime";

/**
 * Where the person grants microphone access: a browser's site settings, or
 * the device's settings for an app.
 */
export type MicrophoneFailureSurface = "browser" | "app";

const MICROPHONE_FAILURE_CODES: ReadonlySet<string> = new Set<CodexRealtimeMicrophoneErrorCode>([
  "permission_denied",
  "device_not_found",
  "device_unavailable",
  "track_ended",
  "acquisition_failed",
]);

/**
 * The microphone failure code of a voice call: a snapshot's `microphone` state,
 * or a rejected start's `CodexRealtimeMicrophoneError`. Null for anything else
 * (an active microphone, or a failure that is not the microphone's).
 */
export function realtimeMicrophoneFailureCode(
  value: unknown,
): CodexRealtimeMicrophoneErrorCode | null {
  const code =
    typeof value === "string"
      ? value
      : value instanceof Error && value.name === "CodexRealtimeMicrophoneError"
        ? (value as { code?: unknown }).code
        : null;
  return typeof code === "string" && MICROPHONE_FAILURE_CODES.has(code)
    ? (code as CodexRealtimeMicrophoneErrorCode)
    : null;
}

/** A voice call's microphone failure, in the host's words. */
export function realtimeMicrophoneFailureText(
  t: OpenGeniText,
  code: CodexRealtimeMicrophoneErrorCode,
  surface: MicrophoneFailureSurface,
): string {
  switch (code) {
    case "permission_denied":
      return surface === "app"
        ? t("realtime.microphoneFailure.permissionDeniedApp")
        : t("realtime.microphoneFailure.permissionDeniedBrowser");
    case "device_not_found":
      return t("realtime.microphoneFailure.deviceNotFound");
    case "device_unavailable":
      return t("realtime.microphoneFailure.deviceUnavailable");
    case "track_ended":
      return t("realtime.microphoneFailure.trackEnded");
    case "acquisition_failed":
      return t("realtime.microphoneFailure.acquisitionFailed");
  }
}

/**
 * Why a voice call failed (other than the microphone), in the host's words.
 * Purchase wording stays out of apps.
 */
export function realtimeFailureText(
  t: OpenGeniText,
  code: CodexRealtimeFailureCode,
  surface: MicrophoneFailureSurface,
): string {
  switch (code) {
    case "insufficient_credits":
      return surface === "app"
        ? t("realtime.startFailure.voiceUnavailable")
        : t("realtime.startFailure.insufficientCredits");
    case "allowance_exhausted":
    case "monthly_model_cost_limit":
      return t("realtime.startFailure.usageLimitReached");
    case "realtime_voice_unavailable":
    case "model_unavailable":
      return t("realtime.startFailure.voiceUnavailable");
    case "region_restricted":
      return t("realtime.startFailure.regionRestricted");
    case "incompatible":
    case "entitlement_denied":
      return t("realtime.startFailure.subscriptionNotSupported");
    case "subscription_disabled":
      return t("realtime.startFailure.subscriptionVoiceOff");
    case "reconnect_required":
      return t("realtime.startFailure.reconnectSubscription");
    case "credential_unavailable":
      return t("realtime.startFailure.accountUnavailable");
    case "voice_unavailable":
      return t("realtime.startFailure.chosenVoiceUnavailable");
    case "rate_limited":
      return t("realtime.startFailure.busy");
    case "timeout":
    case "cancelled":
    case "network_error":
    case "provider_error":
    case "invalid_provider_response":
      return t("realtime.startFailure.serviceUnreachable");
    case "realtime_active":
      return t("realtime.startFailure.alreadyActive");
    case "control_not_active":
      return t("realtime.startFailure.chatPaused");
    case "session_cancelled":
      return t("realtime.startFailure.chatCancelled");
    default:
      return t("realtime.startFailure.generic");
  }
}

/**
 * The text for a voice call's `error`, in the host's words: its microphone
 * failure, otherwise its coded `failureCode`, otherwise, for a call that
 * ended in `error` with no code (`failureCode: null`, as the SDK's controller
 * reports it), a generic failure. The server's own text stays in `error` for
 * logs. A live reconnect without a code keeps the SDK's detail, and a host
 * controller that leaves `failureCode` out words its own `error`.
 */
export function realtimeErrorText(
  t: OpenGeniText,
  snapshot: Pick<SessionRealtimeControllerSnapshot, "error" | "microphone"> & {
    status?: SessionRealtimeControllerSnapshot["status"] | undefined;
    failureCode?: CodexRealtimeFailureCode | null | undefined;
  },
  surface: MicrophoneFailureSurface,
): string | null {
  if (!snapshot.error) return null;
  const microphone = realtimeMicrophoneFailureCode(snapshot.microphone);
  if (microphone) return realtimeMicrophoneFailureText(t, microphone, surface);
  if (snapshot.failureCode) return realtimeFailureText(t, snapshot.failureCode, surface);
  return snapshot.status === "error" && snapshot.failureCode === null
    ? t("realtime.startFailure.generic")
    : snapshot.error;
}

/**
 * The detail for a voice call that could not start, in the host's words: a
 * microphone failure, a coded failure, or, for an uncoded server or network
 * failure, a generic one (the error keeps the server's text for logs). A
 * reason the host or hook already worded keeps its words.
 */
export function realtimeStartFailureText(
  t: OpenGeniText,
  error: unknown,
  surface: MicrophoneFailureSurface,
): string {
  const microphone = realtimeMicrophoneFailureCode(error);
  if (microphone) return realtimeMicrophoneFailureText(t, microphone, surface);
  const code = codexRealtimeFailureCode(error);
  if (code) return realtimeFailureText(t, code, surface);
  if (
    !(error instanceof Error) ||
    !error.message ||
    error.name === "OpenGeniApiError" ||
    error.name === "TypeError"
  ) {
    return t("realtime.startFailure.generic");
  }
  return error.message;
}
