import type {
  CodexRealtimeMicrophoneErrorCode,
  SessionRealtimeControllerSnapshot,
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
 * The text for a voice call's `error`: its microphone failure in the host's
 * words when the snapshot records one, otherwise the SDK's own text.
 */
export function realtimeErrorText(
  t: OpenGeniText,
  snapshot: Pick<SessionRealtimeControllerSnapshot, "error" | "microphone">,
  surface: MicrophoneFailureSurface,
): string | null {
  if (!snapshot.error) return null;
  const code = realtimeMicrophoneFailureCode(snapshot.microphone);
  return code ? realtimeMicrophoneFailureText(t, code, surface) : snapshot.error;
}

/**
 * The detail for a voice call that could not start: a microphone failure in
 * the host's words, otherwise the error's own message.
 */
export function realtimeStartFailureText(
  t: OpenGeniText,
  error: unknown,
  surface: MicrophoneFailureSurface,
): string | undefined {
  const code = realtimeMicrophoneFailureCode(error);
  if (code) return realtimeMicrophoneFailureText(t, code, surface);
  return error instanceof Error ? error.message : undefined;
}
