import { ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE } from "@opengeni/contracts/managed-sign-in-methods";
import { modelDisplayName } from "@opengeni/sdk/model-display";
import type { ErrorDetail } from "./error-message";
import { apiStatusInText, isExpectedApiStatus } from "./error-reference";

/*
 * Errors from the Opengeni API arrive as "Opengeni API 403: missing permission:
 * workspace:admin Reference: <uuid>." That string is for logs and support, not
 * for people (DESIGN.md section 6): the UI says what happened, then what to
 * do, and keeps the status, server message and reference behind "Technical
 * details". These helpers split an error into those parts.
 */

export interface ApiErrorFacts {
  /** HTTP status, when the error came from an API response. */
  status: number | undefined;
  /** Stable machine code from the response body, if any. */
  code: string | undefined;
  /** The request reference for support. */
  reference: string | undefined;
  /** The server's own sentence, without the status prefix or the reference. */
  serverMessage: string | undefined;
}

const API_PREFIX = /^(?:(?:OpenGeni|Opengeni) )?API \d{3}:\s*/u;
const REFERENCE_SUFFIX = /\s*Reference:\s*([\w.:-]+?)\.?\s*$/u;

/** Splits an error into the facts it carries. Never throws. */
export function apiErrorFacts(error: unknown): ApiErrorFacts {
  const record =
    error !== null && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const status = typeof record?.status === "number" ? record.status : undefined;
  const code = typeof record?.code === "string" && record.code ? record.code : undefined;
  let reference =
    typeof record?.correlationId === "string" && record.correlationId
      ? record.correlationId
      : undefined;
  let message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = REFERENCE_SUFFIX.exec(message);
  if (match) {
    reference ??= match[1];
    message = message.slice(0, match.index);
  }
  message = message.replace(API_PREFIX, "").trim();
  return { status, code, reference, serverMessage: message || undefined };
}

/** True for an error that came from an API response (or reads like one). */
export function isApiError(error: unknown): boolean {
  if (apiErrorFacts(error).status !== undefined) return true;
  return error instanceof Error && /^(?:OpenGeni|Opengeni) API\b/u.test(error.message);
}

/**
 * The viewer lacks a permission. Retrying can't help: say who can grant it
 * instead of showing an error.
 */
export function isPermissionDenied(error: unknown): boolean {
  const { status, serverMessage } = apiErrorFacts(error);
  if (status === 403) return true;
  return isApiError(error) && /\bmissing permission\b/iu.test(serverMessage ?? "");
}

const NETWORK_FAILURE =
  /failed to fetch|fetch failed|networkerror|load failed|network request failed/iu;

/**
 * A request that never got a response (offline, DNS, CORS). `fetch` rejects
 * with a TypeError for these, but so do input checks and plain bugs, so the
 * message decides.
 */
function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError && NETWORK_FAILURE.test(error.message);
}

/** "model is not selectable: codex/gpt-6.1-sol" names the model, never its routing id. */
const MODEL_REFUSAL = /^model is not (?:selectable|available): (\S+)$/iu;

/** A server sentence that is safe to show: short, and not a JSON or schema dump. */
function readableServerSentence(message: string | undefined): string | undefined {
  const refusedModel = message ? MODEL_REFUSAL.exec(message.trim())?.[1] : undefined;
  if (refusedModel) {
    return `${modelDisplayName(refusedModel)} isn't available here. Choose another model.`;
  }
  if (!message || message.length > 160 || /^[[{]/u.test(message)) return undefined;
  // A bare code ("invalid_transaction") is not a sentence.
  if (!/\s/u.test(message.trim())) return undefined;
  if (/\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/u.test(message)) return undefined; // env vars, enums
  if (/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/u.test(message)) return undefined; // snake_case codes, fields
  const sentence = message.charAt(0).toLocaleUpperCase() + message.slice(1);
  return /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * `details.code` of the 403s that no admin can fix by giving access: a rule, a
 * plan or a role stopped it, and the server's own sentence says which one and
 * what to do. Any other 403 keeps the generic advice, because its text can name
 * internal permissions.
 */
const WORDED_FORBIDDEN_CODES: readonly string[] = [
  "personal_workspaces_off",
  "account_denied",
  "APPROVAL_REQUIRES_ACCOUNT_OWNER",
  "console_role_required",
  "owner_required",
  "sso_not_offered",
];

/**
 * The server's sentence when a known rule stopped the request, or undefined.
 * `userErrorText` already uses it; a page with its own text for a missing
 * permission asks here first.
 */
export function ruleRefusalText(error: unknown): string | undefined {
  if (apiErrorFacts(error).status !== 403) return undefined;
  const sentence = serverRefusalText(error, WORDED_FORBIDDEN_CODES);
  return !sentence || /[.!?]$/u.test(sentence) ? sentence : `${sentence}.`;
}

/**
 * What to do next, in one sentence. Pair it with a title that says what
 * happened ("Couldn't add the webhook").
 */
export function apiErrorAdvice(error: unknown): string {
  const { status, serverMessage } = apiErrorFacts(error);
  // An admin change waiting for a passkey (the prompt was closed): not a
  // missing permission.
  if (status === 403 && apiErrorDetailCode(error) === ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE) {
    return passkeyStepUpDetails(error)?.passkeyRegistered === false
      ? "Add a passkey to your account, then try again."
      : "Confirm it's you with your passkey, then try again.";
  }
  const ruleRefusal = ruleRefusalText(error);
  if (ruleRefusal) return ruleRefusal;
  if (isPermissionDenied(error)) {
    return "You don't have permission to do this. Ask an admin for access.";
  }
  if (isOutcomeUnknown(error)) {
    return "It may have gone through. Reload the page and check before trying again.";
  }
  if (status === undefined) {
    if (isNetworkFailure(error) || !(error instanceof Error)) {
      return "Check your connection and try again.";
    }
    return "Try again. If it keeps happening, reload the page.";
  }
  if (status === 401) return "Your session ended. Sign in again, then try again.";
  if (status === 404) return "It may have been removed. Reload the page and try again.";
  if (status === 409 || status === 412) {
    // A 409 is often a real conflict ("name is already in use"): say which.
    return (
      readableServerSentence(serverMessage) ??
      "It changed since this page loaded. Reload the page and try again."
    );
  }
  if (status === 400 || status === 422) {
    return readableServerSentence(serverMessage) ?? "Check what you entered and try again.";
  }
  if (status === 429) return "Too many requests right now. Wait a moment and try again.";
  // A route that words its 503 for people marks it with a `details.code`; a bare
  // gateway or proxy message ("upstream unavailable") keeps the generic advice.
  const worded =
    status === 503 && apiErrorDetailCode(error) ? readableServerSentence(serverMessage) : undefined;
  if (worded) return worded;
  if (status >= 500) return "Opengeni couldn't finish the request. Try again in a moment.";
  return "Try again. If it keeps happening, reload the page.";
}

/** The request may have taken effect even though it failed (`outcomeUnknown` on the error). */
export function isOutcomeUnknown(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    (error as { outcomeUnknown?: unknown }).outcomeUnknown === true
  );
}

/**
 * The text to show for a failed action where only one line fits (a toast
 * description, a form error). API errors become advice; an error the app
 * wrote itself keeps its own message. An expected refusal (a 4xx) is only
 * what to do. An unexpected failure ends with "Reference: <id>." for support,
 * which the toast and the shared error renderers turn into a discreet "Copy
 * details" or Technical details instead of printing it. Next to Technical
 * details (which already show the reference), use
 * `userErrorTextWithoutReference`.
 */
export function userErrorText(error: unknown, fallback?: string): string {
  const text = userErrorTextWithoutReference(error, fallback);
  if (!isApiError(error)) return text;
  const { status, reference } = apiErrorFacts(error);
  const message = error instanceof Error ? error.message : "";
  if (isExpectedApiStatus(status ?? apiStatusInText(message))) return text;
  return reference ? `${text} Reference: ${reference}.` : text;
}

/**
 * A user-facing error for a form or dialog, keeping the original as its cause.
 * An API error becomes what to do next, never its raw "Opengeni API ..." text.
 */
export function userFacingError(error: unknown, message = userErrorText(error)): Error {
  return new Error(message, { cause: error });
}

/**
 * `userErrorText` without the request reference, for places that show the
 * reference behind Technical details already (`apiErrorDetails`,
 * `apiErrorTechnicalFacts`).
 */
export function userErrorTextWithoutReference(error: unknown, fallback?: string): string {
  if (isApiError(error) || isNetworkFailure(error)) return apiErrorAdvice(error);
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback ?? "Something went wrong. Try again.";
}

/** `details.code` from an API error body, when it has one. */
export function apiErrorDetailCode(error: unknown): string | undefined {
  const details =
    error !== null && typeof error === "object"
      ? (error as { details?: unknown }).details
      : undefined;
  const code =
    details !== null && typeof details === "object"
      ? (details as { code?: unknown }).code
      : undefined;
  return typeof code === "string" && code ? code : undefined;
}

function passkeyStepUpDetails(error: unknown): { passkeyRegistered?: unknown } | undefined {
  const details =
    error !== null && typeof error === "object"
      ? (error as { details?: unknown }).details
      : undefined;
  return details !== null && typeof details === "object"
    ? (details as { passkeyRegistered?: unknown })
    : undefined;
}

/**
 * The server's own sentence for an expected refusal (a 4xx) whose
 * `details.code` is one of `detailCodes`. A route that words each refusal for
 * people (what happened, then what to do next) marks it with such a code, and
 * the page that knows the code shows the sentence instead of the generic advice
 * `userErrorText` gives for its status. Undefined for any other error, so fall
 * back to `userErrorText`.
 */
export function serverRefusalText(
  error: unknown,
  detailCodes: readonly string[],
): string | undefined {
  const { status, serverMessage } = apiErrorFacts(error);
  if (status === undefined || status < 400 || status >= 500 || !serverMessage) return undefined;
  const code = apiErrorDetailCode(error);
  return code && detailCodes.includes(code) ? serverMessage : undefined;
}

/**
 * Props for `ErrorMessage`'s Technical details: the reference (with Copy),
 * then the status, code and the server's own message.
 */
export function apiErrorDetails(error: unknown): {
  reference?: string;
  details: ErrorDetail[];
} {
  const { status, code, reference, serverMessage } = apiErrorFacts(error);
  const details: ErrorDetail[] = [];
  if (status !== undefined) details.push({ label: "Status", value: `HTTP ${status}` });
  if (code) details.push({ label: "Code", value: code });
  if (serverMessage) details.push({ label: "Message", value: serverMessage });
  return reference ? { reference, details } : { details };
}

/** Every Technical details fact of an error, the reference last with Copy. Empty for app errors. */
export function apiErrorTechnicalFacts(error: unknown): ErrorDetail[] {
  if (!isApiError(error)) return [];
  const { reference, details } = apiErrorDetails(error);
  return reference
    ? [...details, { label: "Reference", value: reference, copyable: true }]
    : details;
}
