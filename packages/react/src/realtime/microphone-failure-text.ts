import {
  codexRealtimeFailureCode,
  codexRealtimeRefusal,
  type CodexRealtimeFailureCode,
  type CodexRealtimeMicrophoneErrorCode,
  type SessionRealtimeControllerSnapshot,
} from "@opengeni/sdk/realtime";
import { englishMessages } from "../messages/en";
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
    case "invalid_request":
      return t("realtime.startFailure.refusedInThisChat");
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
 * The host's own words for `key`, otherwise `serverText`: the server's and the
 * SDK's English says more than the built-in English, but doesn't belong in an
 * app that is in another language.
 */
export function hostWordsOr(t: OpenGeniText, key: HostWordsKey, serverText: string): string {
  const text = t(key);
  return text === englishMessages[key] ? serverText : text;
}

type HostWordsKey =
  | "realtime.realtimeControl.keepingThisVoiceConversationConnected"
  | "realtime.sessionRealtime.thisVoiceModelIsUnavailable"
  | "realtime.startFailure.generic"
  | (typeof UNAVAILABLE_MESSAGE_KEYS)[keyof typeof UNAVAILABLE_MESSAGE_KEYS];

/**
 * {@link realtimeFailureText}, but a used-up allowance keeps the server's text
 * unless the host has its own words: it says whose limit it is and when it resets.
 */
function failureTextWithDetail(
  t: OpenGeniText,
  code: CodexRealtimeFailureCode,
  surface: MicrophoneFailureSurface,
  serverText: string | undefined,
): string {
  return code === "allowance_exhausted" && serverText
    ? hostWordsOr(t, "realtime.startFailure.usageLimitReached", serverText)
    : realtimeFailureText(t, code, surface);
}

const UNAVAILABLE_MESSAGE_KEYS = {
  insufficient_credits: "realtime.startFailure.insufficientCredits",
  allowance_exhausted: "realtime.startFailure.usageLimitReached",
  monthly_model_cost_limit: "realtime.startFailure.usageLimitReached",
  credits_disabled: "realtime.startFailure.voiceUnavailable",
  region_restricted: "realtime.startFailure.regionRestricted",
} as const;

/**
 * Why a voice model in the list can't be used: the host's own words for its
 * `unavailableCode` (its general ones for a code this version doesn't know),
 * otherwise the server's reason. Without purchase prompts, a reason about
 * buying becomes a plain one.
 */
export function realtimeUnavailableText(
  t: OpenGeniText,
  model: {
    unavailableReason: string | null;
    unavailableCode?: string | null | undefined;
  },
  showPurchasePrompts: boolean,
): string | null {
  const { unavailableReason: reason, unavailableCode: code } = model;
  if (!code) return reason;
  if (
    !showPurchasePrompts &&
    (code === "insufficient_credits" || code === "subscription_plan_required")
  ) {
    return t("realtime.sessionRealtime.thisVoiceModelIsUnavailable");
  }
  if (reason === null) return null;
  const key = Object.hasOwn(UNAVAILABLE_MESSAGE_KEYS, code)
    ? UNAVAILABLE_MESSAGE_KEYS[code as keyof typeof UNAVAILABLE_MESSAGE_KEYS]
    : "realtime.sessionRealtime.thisVoiceModelIsUnavailable";
  return hostWordsOr(t, key, reason);
}

/** {@link realtimeBusyRetryText} as its two sentences: the reason, and what the call does. */
export function realtimeBusyRetryParts(
  t: OpenGeniText,
  snapshot: Pick<SessionRealtimeControllerSnapshot, "busyRetry">,
  secondsLeft: number | null = null,
): { reason: string; action: string } | null {
  if (!snapshot.busyRetry) return null;
  const { reconnecting } = snapshot.busyRetry;
  return {
    reason: t("realtime.busyRetry.busy"),
    action:
      secondsLeft === null
        ? t(reconnecting ? "realtime.busyRetry.reconnecting" : "realtime.busyRetry.tryingAgain")
        : t(
            reconnecting ? "realtime.busyRetry.reconnectingIn" : "realtime.busyRetry.tryingAgainIn",
            { seconds: secondsLeft },
          ),
  };
}

/**
 * What to say while a busy voice service refuses a call that keeps trying by
 * itself (the snapshot's `busyRetry`), or null when none does. Without
 * `secondsLeft` (see `useRealtimeBusySecondsLeft`) the words stay the same
 * through every wait and try, so a screen reader reads them once.
 */
export function realtimeBusyRetryText(
  t: OpenGeniText,
  snapshot: Pick<SessionRealtimeControllerSnapshot, "busyRetry">,
  secondsLeft: number | null = null,
): string | null {
  const parts = realtimeBusyRetryParts(t, snapshot, secondsLeft);
  return parts && `${parts.reason} ${parts.action}`;
}

/**
 * The text for a voice call's `error`, in the host's words: its microphone
 * failure, otherwise its coded `failureCode`, otherwise, for a call that
 * ended in `error` with no code (`failureCode: null`, as the SDK's controller
 * reports it), a generic failure. The server's own text stays in `error` for
 * logs. A call that is still trying says that instead of asking the person to
 * try again. A live reconnect without a code keeps the SDK's detail unless the
 * host has its own words for reconnecting, and a host controller that leaves
 * `failureCode` out words its own `error`.
 */
export function realtimeErrorText(
  t: OpenGeniText,
  snapshot: Pick<SessionRealtimeControllerSnapshot, "error" | "microphone"> & {
    status?: SessionRealtimeControllerSnapshot["status"] | undefined;
    failureCode?: CodexRealtimeFailureCode | null | undefined;
    busyRetry?: SessionRealtimeControllerSnapshot["busyRetry"] | undefined;
  },
  surface: MicrophoneFailureSurface,
): string | null {
  const busy = realtimeBusyRetryText(t, { busyRetry: snapshot.busyRetry ?? null });
  if (busy) return busy;
  if (!snapshot.error) return null;
  const microphone = realtimeMicrophoneFailureCode(snapshot.microphone);
  if (microphone) return realtimeMicrophoneFailureText(t, microphone, surface);
  if (snapshot.failureCode) {
    return failureTextWithDetail(t, snapshot.failureCode, surface, snapshot.error);
  }
  if (snapshot.failureCode !== null) return snapshot.error;
  return snapshot.status === "error"
    ? t("realtime.startFailure.generic")
    : hostWordsOr(
        t,
        "realtime.realtimeControl.keepingThisVoiceConversationConnected",
        snapshot.error,
      );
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
  if (code) return failureTextWithDetail(t, code, surface, codexRealtimeRefusal(error)?.message);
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
