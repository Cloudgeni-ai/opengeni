import type { CodexRealtimeMicrophoneError } from "../codex-realtime";
import { OpenGeniApiError } from "../errors";

export type CodexRealtimeRefusal = { code: string; message: string };

/**
 * Stable reasons a voice call could not start or keep going, other than the
 * microphone. New codes may be added; word an unknown one generically.
 */
export type CodexRealtimeFailureCode =
  // Opengeni refused deployment-funded voice (see `refusal`).
  | "insufficient_credits"
  | "allowance_exhausted"
  | "monthly_model_cost_limit"
  | "realtime_voice_unavailable"
  | "region_restricted"
  // The connected subscription or the voice provider.
  | "incompatible"
  | "entitlement_denied"
  | "subscription_disabled"
  | "reconnect_required"
  | "credential_unavailable"
  | "model_unavailable"
  | "voice_unavailable"
  | "rate_limited"
  | "timeout"
  | "cancelled"
  | "network_error"
  | "provider_error"
  | "invalid_provider_response"
  | "invalid_request"
  // The session's state.
  | "realtime_active"
  | "control_not_active"
  | "session_cancelled";

export const REALTIME_FAILURE_CODES: ReadonlySet<string> = new Set<CodexRealtimeFailureCode>([
  "insufficient_credits",
  "allowance_exhausted",
  "monthly_model_cost_limit",
  "realtime_voice_unavailable",
  "region_restricted",
  "incompatible",
  "entitlement_denied",
  "subscription_disabled",
  "reconnect_required",
  "credential_unavailable",
  "model_unavailable",
  "voice_unavailable",
  "rate_limited",
  "timeout",
  "cancelled",
  "network_error",
  "provider_error",
  "invalid_provider_response",
  "invalid_request",
  "realtime_active",
  "control_not_active",
  "session_cancelled",
]);

const REALTIME_REFUSAL_CODES = new Set([
  "insufficient_credits",
  "allowance_exhausted",
  "monthly_model_cost_limit",
  "realtime_voice_unavailable",
  "region_restricted",
]);

/** A definitive credit/availability refusal from Opengeni, with its plain message. */
export function codexRealtimeRefusal(error: unknown): CodexRealtimeRefusal | null {
  if (!(error instanceof OpenGeniApiError) || !error.code) return null;
  if (!REALTIME_REFUSAL_CODES.has(error.code)) return null;
  const message = apiErrorMessage(error);
  return {
    code: error.code,
    message:
      message ??
      (error.code === "insufficient_credits"
        ? "Live voice needs credits. Add credits to continue."
        : "Live voice is unavailable right now."),
  };
}

/**
 * The coded reason of a failed voice request: an Opengeni refusal's `code`,
 * otherwise the error's `details.reason` (the provider, subscription or
 * session-state reason). Null when the failure carries no known code.
 */
export function codexRealtimeFailureCode(error: unknown): CodexRealtimeFailureCode | null {
  // By name too, so an error from another copy of this package still reads.
  if (!(error instanceof Error) || error.name !== "OpenGeniApiError") return null;
  const { code, details } = error as { code?: unknown; details?: Record<string, unknown> };
  if (typeof code === "string" && REALTIME_REFUSAL_CODES.has(code)) {
    return code as CodexRealtimeFailureCode;
  }
  const reason = details?.reason;
  return typeof reason === "string" && REALTIME_FAILURE_CODES.has(reason)
    ? (reason as CodexRealtimeFailureCode)
    : null;
}

/** The wait the server asked for before another try, or null when it gave none. */
export function realtimeRetryAfterMs(error: unknown): number | null {
  const seconds = (error as { details?: Record<string, unknown> } | null)?.details
    ?.retryAfterSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? Math.ceil(seconds * 1_000)
    : null;
}

export class CodexRealtimeGenerationError extends Error {
  readonly name = "CodexRealtimeGenerationError";
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function microphoneFailureMessage(error: CodexRealtimeMicrophoneError): string {
  switch (error.code) {
    case "permission_denied":
      return "Microphone access is blocked. Allow it in site settings, then try again.";
    case "device_not_found":
      return "No microphone was found. Connect one, then try again.";
    case "device_unavailable":
      return "Your microphone is busy or unavailable. Close other apps using it, then try again.";
    default:
      return /timed out/i.test(error.message)
        ? "Microphone access wasn't granted in time. Allow it when your browser asks, then try again."
        : "The microphone could not start. Try again.";
  }
}

/** The server's own message, without the transport prefix or reference id. */
function apiErrorMessage(error: OpenGeniApiError): string | null {
  try {
    const body = JSON.parse(error.body) as Record<string, unknown>;
    const nested =
      body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : body;
    return typeof nested.message === "string" && nested.message ? nested.message : null;
  } catch {
    return null;
  }
}

export function safeError(error: unknown): string {
  if (error instanceof OpenGeniApiError) {
    const message = apiErrorMessage(error);
    if (message) return /[.!?]$/.test(message) ? message : `${message}.`;
  }
  return error instanceof Error ? error.message : "Live voice failed in this browser.";
}
