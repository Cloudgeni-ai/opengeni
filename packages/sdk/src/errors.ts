import {
  parseSessionUsageLimitReachedRefusal,
  type ParsedSessionUsageLimitReachedRefusal,
} from "@opengeni/contracts/session-usage-limit-refusal";
import { isDomException } from "./dom-compat";

/**
 * Stable `OpenGeniApiError.code` for a deployment parked for maintenance or an
 * update. The parked API answers every request with `{"error":"maintenance"}`
 * (normally HTTP 503) before any application code runs, so nothing was
 * accepted: the error is retryable and never outcome-unknown.
 */
export const OPENGENI_MAINTENANCE_ERROR_CODE = "maintenance";

/**
 * `OpenGeniApiError.details.code` when this deployment can never deliver a
 * native app's push registration (`registerNativePushDevice`): it doesn't list
 * the app's bundle identifier or package name, or it has no push credentials
 * for the platform. Retrying won't help. Same value as the contracts export,
 * kept here so this module stays free of the contracts root (and zod).
 */
export const NATIVE_PUSH_UNAVAILABLE_DETAIL_CODE = "native_push_unavailable";

/** Was this push registration refused because the deployment can't push to the app? */
export function isNativePushUnavailableError(error: unknown): error is OpenGeniApiError {
  return (
    error instanceof OpenGeniApiError && error.details?.code === NATIVE_PUSH_UNAVAILABLE_DETAIL_CODE
  );
}

/** Error for a non-2xx Opengeni API response. */
export class OpenGeniApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly correlationId: string | undefined;
  /** True only when an uncontrolled transport failed after a mutation may have been accepted. */
  readonly outcomeUnknown: boolean;
  readonly body: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    body: string,
    options: {
      code?: string | undefined;
      retryable?: boolean | undefined;
      correlationId?: string | undefined;
      outcomeUnknown?: boolean | undefined;
      displayMessage?: string | undefined;
      mutation?: boolean | undefined;
    } = {},
  ) {
    const decoded = decodeApiErrorBody(body);
    const correlationId = decoded?.requestId ?? boundedCorrelationId(options.correlationId);
    const gatewayFailure = status >= 502 && status <= 504;
    const fromResponse = options.mutation !== undefined;
    const maintenance = decoded?.code === OPENGENI_MAINTENANCE_ERROR_CODE;
    const message = decoded?.message ?? (fromResponse ? "Request failed." : body || "(empty body)");
    const displayMessage =
      options.displayMessage ??
      (maintenance && fromResponse
        ? "The service is updating. Try again in a moment."
        : gatewayFailure && fromResponse
          ? (decoded?.message ?? "The workspace is temporarily unavailable — retry.")
          : `API ${status}: ${message}`);
    // A maintenance answer comes from the parked responder, not the request
    // handler, so a reference would point nowhere useful.
    super(
      correlationId && !(maintenance && fromResponse)
        ? `${displayMessage} Reference: ${correlationId}.`
        : displayMessage,
    );
    this.name = "OpenGeniApiError";
    this.status = status;
    this.code =
      options.code ??
      decoded?.code ??
      (gatewayFailure && fromResponse ? "upstream_unavailable" : undefined);
    this.retryable = options.retryable ?? decoded?.retryable ?? retryableApiStatus(status);
    this.correlationId = correlationId;
    this.outcomeUnknown =
      options.outcomeUnknown ??
      decoded?.outcomeUnknown ??
      (gatewayFailure && !!options.mutation && !decoded);
    this.body = !fromResponse || decoded ? body : "";
    this.details = decoded?.details;
  }
}

/** Deployment or organization setup must be completed before private chats can be created. */
export class OpenGeniSetupError extends OpenGeniApiError {
  constructor(error: OpenGeniApiError) {
    super(error.status, error.body, {
      code: "OPENGENI_SETUP_REQUIRED",
      retryable: false,
      correlationId: error.correlationId,
      displayMessage:
        "Private chats require organization_private_session_settings.enabled (migration 0323). " +
        "An organization owner or admin can enable Only me chats in the web app under Organization settings > Security & data, " +
        "or use updateOrganizationPrivateSessionSettings from @opengeni/sdk/organization-private-session-settings " +
        "with enabled: true, the current expectedVersion and a stable operationId " +
        "(PATCH /v1/organizations/:organizationId/private-session-settings; an organization key needs workspace:admin). " +
        "If platform readiness is unavailable, ask the deployment operator to activate session tenancy first.",
    });
    this.name = "OpenGeniSetupError";
  }
}

/** A settled usage ceiling refuses the next call; retry after reset or an authorized grant. */
export class OpenGeniAllowanceExhaustedError extends OpenGeniApiError {
  readonly scope: "workspace" | "member";
  readonly resetsAt: string | null;
  readonly subjectId: string | undefined;

  constructor(
    status: number,
    body: string,
    options: ConstructorParameters<typeof OpenGeniApiError>[2] = {},
  ) {
    super(status, body, {
      ...options,
      code: "allowance_exhausted",
      retryable: false,
      outcomeUnknown: false,
    });
    this.name = "OpenGeniAllowanceExhaustedError";
    const refusal = allowanceExhaustedFields(body);
    this.scope = refusal?.scope ?? "workspace";
    this.resetsAt = refusal?.resetsAt ?? null;
    this.subjectId = refusal?.subjectId;
  }
}

/**
 * The task's root usage limit is reached: recorded API-equivalent model usage
 * is at or above the limit. Not a credit or billing failure and not retryable
 * by waiting; a person can raise or remove the limit, then send again.
 */
export class OpenGeniSessionUsageLimitReachedError extends OpenGeniApiError {
  readonly rootSessionId: string | undefined;
  readonly limitMicros: number | undefined;
  readonly usedMicros: number | undefined;

  constructor(
    status: number,
    body: string,
    options: ConstructorParameters<typeof OpenGeniApiError>[2] = {},
  ) {
    super(status, body, {
      ...options,
      code: "session_usage_limit_reached",
      retryable: false,
      outcomeUnknown: false,
    });
    this.name = "OpenGeniSessionUsageLimitReachedError";
    const refusal = sessionUsageLimitReachedFields(body);
    this.rootSessionId = refusal?.rootSessionId;
    this.limitMicros = refusal?.limitMicros;
    this.usedMicros = refusal?.usedMicros;
  }
}

/**
 * The server did not accept or confirm a requested task usage limit, so it
 * predates usage limits (or limits are not enabled there). `sessionId` is null
 * when the server rejected the create before creating anything; otherwise the
 * session exists without a confirmed limit and no initial work was started by
 * this SDK's request (an older server rejects it up front).
 */
export class OpenGeniSessionUsageLimitUnsupportedError extends Error {
  readonly code = "session_usage_limit_unsupported";
  readonly sessionId: string | null;

  constructor(message: string, options: { sessionId?: string | null; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "OpenGeniSessionUsageLimitUnsupportedError";
    this.sessionId = options.sessionId ?? null;
  }
}

/**
 * True only when a create was refused because the server rejected the
 * `startMode` field itself: servers that predate usage limits accept only
 * `realtime` there. Matches the session create route's 422 validation
 * envelope (`Invalid session create request: <fields> failed schema
 * validation`) and a 400 request-body envelope whose issues name `startMode`.
 * Any other validation error stays an ordinary API error.
 */
export function rejectsStartModeField(error: OpenGeniApiError): boolean {
  if (error.status !== 400 && error.status !== 422) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(error.body);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const record = parsed as Record<string, unknown>;
  const envelope =
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : record;
  const message = typeof envelope.message === "string" ? envelope.message : "";
  const fields = /^Invalid session create request: (.+) failed schema validation$/.exec(message);
  if (
    envelope.code === "INVALID_SESSION_CREATE_REQUEST" &&
    fields?.[1]?.split(/,\s*/).includes("startMode")
  ) {
    return true;
  }
  const details =
    envelope.details && typeof envelope.details === "object"
      ? (envelope.details as Record<string, unknown>)
      : null;
  const issues = Array.isArray(details?.issues) ? details.issues : [];
  return issues.some((issue) => {
    if (!issue || typeof issue !== "object") return false;
    const path = (issue as Record<string, unknown>).path;
    return (
      path === "startMode" || (Array.isArray(path) && path.length === 1 && path[0] === "startMode")
    );
  });
}

/** The committed limit differs from the one requested: never report success. */
export function sessionUsageLimitNotConfirmed(
  sessionId: string,
): OpenGeniSessionUsageLimitUnsupportedError {
  return new OpenGeniSessionUsageLimitUnsupportedError(
    "The server did not confirm the requested usage limit; it may not support usage limits. Read the limit again before relying on it.",
    { sessionId },
  );
}

/** Whether the committed state is the limit and recurring window that were requested. */
export function sessionUsageLimitConfirmed(
  request: {
    limitMicros: number | null;
    window?: { period: "day"; timeZone: string } | null | undefined;
  },
  committed: {
    limitMicros: number | null;
    window?: { period: "day"; timeZone: string } | undefined;
  },
): boolean {
  if (committed.limitMicros !== request.limitMicros) return false;
  if (request.window === undefined) return true;
  if (request.window === null) return committed.window === undefined;
  return (
    committed.window?.period === request.window.period &&
    committed.window.timeZone === request.window.timeZone
  );
}

/** Parse a session usage limit refusal from an API error envelope body. */
export function sessionUsageLimitReachedFields(
  body: string,
): ParsedSessionUsageLimitReachedRefusal | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const root = parsed as Record<string, unknown>;
    return parseSessionUsageLimitReachedRefusal(
      root.error && typeof root.error === "object" && !Array.isArray(root.error)
        ? root.error
        : root,
    );
  } catch {
    return null;
  }
}

/** Accept both the API error envelope and the standalone admission refusal. */
export function allowanceExhaustedFields(body: string): {
  scope: "workspace" | "member";
  resetsAt: string | null;
  subjectId?: string;
} | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const root = parsed as Record<string, unknown>;
    const error =
      root.error && typeof root.error === "object" && !Array.isArray(root.error)
        ? (root.error as Record<string, unknown>)
        : root;
    if (error.code !== "allowance_exhausted") return null;
    const fields =
      error.details && typeof error.details === "object" && !Array.isArray(error.details)
        ? (error.details as Record<string, unknown>)
        : error;
    if (fields.scope !== "workspace" && fields.scope !== "member") return null;
    if (fields.resetsAt !== null && typeof fields.resetsAt !== "string") return null;
    return {
      scope: fields.scope,
      resetsAt: fields.resetsAt,
      ...(typeof fields.subjectId === "string" ? { subjectId: fields.subjectId } : {}),
    };
  } catch {
    return null;
  }
}

export type OpenGeniSecureContextRequiredReason = "insecure_context" | "web_crypto_unavailable";

/**
 * A browser operation requires secure-context-only platform capabilities.
 * Callers may key UI behavior on the stable `secure_context_required` code;
 * `reason` exists only to keep the human guidance truthful.
 */
export class OpenGeniSecureContextRequiredError extends Error {
  readonly code = "secure_context_required" as const;
  readonly retryable = false;
  readonly reason: OpenGeniSecureContextRequiredReason;

  constructor(reason: OpenGeniSecureContextRequiredReason) {
    super(
      reason === "insecure_context"
        ? "Couldn’t attach this file because this page is open over HTTP. Attachments require a secure HTTPS connection. Open the secure site or configure HTTPS for this deployment."
        : "Couldn’t attach this file because secure browser cryptography is unavailable. Attachments require HTTPS and Web Crypto support. Open a secure site in a supported browser or configure HTTPS for this deployment.",
    );
    this.name = "OpenGeniSecureContextRequiredError";
    this.reason = reason;
  }
}

/**
 * True when the API answered with the maintenance marker: the deployment is
 * being updated and will answer again on its own. Retry later; do not show it
 * as a failure of the request itself.
 */
export function isMaintenanceError(error: unknown): boolean {
  if (error instanceof OpenGeniApiError) return error.code === OPENGENI_MAINTENANCE_ERROR_CODE;
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { status?: unknown }).status === "number" &&
    (error as { code?: unknown }).code === OPENGENI_MAINTENANCE_ERROR_CODE
  );
}

/**
 * Stable `details.code` of the 403 for approving an action that runs on
 * another person's own (Only me) login: only that person, through their own
 * session, personal API key or `asUser` token, can approve it. Anyone who can
 * control the chat may still decline it. The message names who can approve.
 */
export const APPROVAL_REQUIRES_ACCOUNT_OWNER_CODE = "APPROVAL_REQUIRES_ACCOUNT_OWNER";

/** True when an approval was refused because only the account's owner can approve it. */
export function isApprovalRequiresAccountOwnerError(error: unknown): error is OpenGeniApiError {
  return (
    error instanceof OpenGeniApiError &&
    error.status === 403 &&
    error.details?.code === APPROVAL_REQUIRES_ACCOUNT_OWNER_CODE
  );
}

/** The code of a `stopSession` with `expectOnlyReply` that would also end more. */
export const STOP_NEEDS_CONFIRMATION_CODE = "stop_needs_confirmation";

/**
 * What a refused `stopSession({ expectOnlyReply: true })` would also end:
 * working sub-sessions and running background commands. Null for any other
 * error. Nothing was stopped; stopping again without `expectOnlyReply` ends
 * them all.
 */
export function stopNeedsConfirmation(
  error: unknown,
): { subSessionCount: number; backgroundCommandCount: number } | null {
  if (
    !(error instanceof OpenGeniApiError) ||
    error.status !== 409 ||
    error.code !== STOP_NEEDS_CONFIRMATION_CODE
  ) {
    return null;
  }
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return {
    subSessionCount: count(error.details?.subSessionCount),
    backgroundCommandCount: count(error.details?.backgroundCommandCount),
  };
}

function decodeApiErrorBody(body: string): {
  code: string | undefined;
  message: string | undefined;
  requestId: string | undefined;
  retryable: boolean | undefined;
  outcomeUnknown: boolean | undefined;
  details: Record<string, unknown> | undefined;
} | null {
  if (!body) return null;
  try {
    const decoded: unknown = JSON.parse(body);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    const record = decoded as Record<string, unknown>;
    // The parked maintenance server answers `{"error":"maintenance"}`: a bare
    // marker string instead of the error envelope. Nothing ran, so it is
    // retryable and the outcome of a mutation is known (not accepted).
    if (
      typeof record.error === "string" &&
      record.error.trim().toLowerCase() === OPENGENI_MAINTENANCE_ERROR_CODE
    ) {
      return {
        code: OPENGENI_MAINTENANCE_ERROR_CODE,
        message: undefined,
        requestId: undefined,
        retryable: true,
        outcomeUnknown: false,
        details: undefined,
      };
    }
    const nested =
      record.error && typeof record.error === "object" && !Array.isArray(record.error)
        ? (record.error as Record<string, unknown>)
        : record;
    const code = boundedApiField(nested.code);
    const message = boundedApiField(nested.message);
    const requestId = boundedCorrelationId(nested.requestId);
    const retryable = typeof nested.retryable === "boolean" ? nested.retryable : undefined;
    const outcomeUnknown =
      typeof nested.outcomeUnknown === "boolean" ? nested.outcomeUnknown : undefined;
    const details = boundedApiDetails(nested.details);
    if (
      !code &&
      !message &&
      !requestId &&
      retryable === undefined &&
      outcomeUnknown === undefined &&
      !details
    )
      return null;
    return {
      code,
      message,
      requestId,
      retryable,
      outcomeUnknown,
      details,
    };
  } catch {
    return null;
  }
}

const PUBLIC_BILLING_ACTIONS: ReadonlySet<string> = new Set([
  "upgrade",
  "add_credits",
  "upgrade_plan",
]);

function boundedApiDetails(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record).slice(0, 16);
  const details: Record<string, unknown> = {};
  for (const [key, entry] of entries) {
    if (!/^[a-zA-Z][\w.-]{0,63}$/.test(key)) continue;
    if (typeof entry === "string") {
      const bounded = boundedApiField(entry);
      if (bounded !== undefined) details[key] = bounded;
    } else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) {
      details[key] = entry;
    } else if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
      // A short list of names (repositories, allowed modes), each bounded.
      details[key] = entry
        .slice(0, 16)
        .map((item) => boundedApiField(item))
        .filter((item): item is string => item !== undefined);
    } else if (
      key === "current" &&
      record.reason === "model_settings_mismatch" &&
      typeof entry === "object" &&
      !Array.isArray(entry)
    ) {
      const current = entry as Record<string, unknown>;
      const model = boundedApiField(current.model);
      const reasoningEffort = boundedApiField(current.reasoningEffort);
      const latencyMode = boundedApiField(current.latencyMode);
      if (model && reasoningEffort && latencyMode) {
        details.current = { model, reasoningEffort, latencyMode };
      }
    } else if (
      key === "action" &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      PUBLIC_BILLING_ACTIONS.has(String((entry as Record<string, unknown>).type)) &&
      (entry as Record<string, unknown>).href === "/billing"
    ) {
      // Preserve the bounded public billing actions (seat limit, Add credits,
      // Upgrade to Pro), not arbitrary nested data.
      details.action = { type: String((entry as Record<string, unknown>).type), href: "/billing" };
    }
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function boundedApiField(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const bytes = new TextEncoder().encode(value);
  return bytes.byteLength <= 512 ? value : new TextDecoder().decode(bytes.slice(0, 512));
}

function retryableApiStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function boundedCorrelationId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 128 || !/^[\w.:-]+$/.test(value)) {
    return;
  }
  return value;
}

/** A legacy short-lived session-list snapshot cursor can no longer be continued. */
export class OpenGeniSessionListCursorError extends OpenGeniApiError {}

/** The browser bundle and API disagree about their state-changing wire contract. */
export class OpenGeniApiContractMismatchError extends Error {
  readonly expected: string;
  readonly actual: string;

  constructor(expected: string, actual: string) {
    super(`API contract mismatch: client expects ${expected}, API serves ${actual}`);
    this.name = "OpenGeniApiContractMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

/** Error for an unrecoverable event-stream condition (not a transient drop). */
export class OpenGeniStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenGeniStreamError";
  }
}

/**
 * Brand-neutral end-user copy for a failed SDK operation. Error.message, body,
 * details and typed fields remain unchanged for diagnostics and host policy.
 * Never use this to rewrite user, assistant or tool content.
 */
export function formatErrorMessage(
  error: unknown,
  fallback = "The request could not be completed.",
): string {
  if (error instanceof OpenGeniApiError) {
    let message: string;
    if (error.outcomeUnknown) {
      message = "The request could not be confirmed. Check its status before retrying.";
    } else if (error.code === OPENGENI_MAINTENANCE_ERROR_CODE) {
      // A planned update, not a failure: the reference would only name the
      // maintenance responder, so it is omitted.
      return "The service is updating. Try again in a moment.";
    } else if (
      error instanceof OpenGeniSetupError ||
      error.code === "OPENGENI_SETUP_REQUIRED" ||
      error.code === "SESSION_TENANCY_NOT_ACTIVATED"
    ) {
      message = "Private conversations are unavailable. Ask an administrator to enable them.";
    } else if (error.details?.code === "not_available_for_viewer") {
      message = "This app's assistant is not available for this viewer.";
    } else if (error.details?.code === "site_budget_exhausted") {
      message = "This app's assistant has reached its usage limit for now.";
    } else if (error.details?.code === "site_budget_busy") {
      message = "This app's assistant is busy. Try again in a moment.";
    } else if (error.details?.code === "site_platform_brake_engaged") {
      message = "This app's assistant is paused for visitors right now.";
    } else if (error.code === "allowance_exhausted") {
      message = "Usage limit reached. Wait for the reset or ask an administrator for more usage.";
    } else if (error.code === "seat_limit_reached") {
      // The refusal names the one plan that adds the seat when the server knows it.
      const label = error.details?.upgradePlanLabel;
      const named = typeof label === "string" && label.trim() ? label.trim() : null;
      message =
        error.details?.askOwner === true
          ? !named
            ? "This organization is full. Ask an organization owner to upgrade."
            : error.details?.upgradePlan === "enterprise"
              ? `Ask an organization owner about ${named}.`
              : `Ask an organization owner to upgrade to ${named}.`
          : !named
            ? "Your organization has reached its seat limit. Upgrade the plan to add people."
            : error.details?.upgradePlan === "enterprise"
              ? `Talk to us about ${named} to add more people.`
              : `Upgrade to ${named} to add more people.`;
    } else if (error instanceof OpenGeniSessionListCursorError) {
      message = "The conversation list changed. Refresh and try again.";
    } else if (error.status === 401) {
      message = "Sign in to continue.";
    } else if (error.details?.code === "subscription_api_unavailable") {
      message =
        "Connected subscriptions are only available in the Opengeni apps. Choose a credit-billed model for API use.";
    } else if (error.status === 403) {
      message = "You don’t have permission to do that.";
    } else if (error.status === 404) {
      message = "The requested item is unavailable.";
    } else if (error.details?.code === "api_credits_required") {
      message = "API usage uses credits, not your plan credit. Add credits to continue.";
    } else if (error.details?.code === "byok_paid_credit_required") {
      message =
        error.details?.action &&
        (error.details.action as { type?: unknown }).type === "upgrade_plan"
          ? "Upgrade to Pro to use your own key."
          : "Add credits to use your own key.";
    } else if (error.details?.code === "subscription_plan_required") {
      message = "Upgrade to Pro to use your own subscription.";
    } else if (error.status === 402 || error.code === "payment_required") {
      message = "There are not enough credits to continue.";
    } else if (error.status === 429 || error.code === "rate_limited") {
      message = error.retryable
        ? "Too many requests. Wait a moment and try again."
        : "This request is unavailable. Ask an administrator for help.";
    } else if (error.status === 409) {
      message = "The request conflicts with the current state. Refresh and try again.";
    } else if (error.status === 400 || error.status === 422) {
      message = "The request could not be accepted. Check your input and try again.";
    } else if (error.status === 408 || error.status === 425 || error.status === 0) {
      message = error.retryable
        ? "The connection could not be completed. Try again later."
        : fallback;
    } else if (error.status >= 500) {
      message = error.retryable
        ? "The service is temporarily unavailable. Try again later."
        : "The service is unavailable. Ask an administrator for help.";
    } else {
      message = fallback;
    }
    // A refusal the person can act on (a 4xx) is only what to do; the request
    // reference is for support, so it stays with unexpected failures.
    const expected = error.status >= 400 && error.status < 500 && !error.outcomeUnknown;
    return error.correlationId && !expected
      ? `${message} Reference: ${error.correlationId}.`
      : message;
  }
  if (
    error instanceof OpenGeniSecureContextRequiredError ||
    (error instanceof Error && "code" in error && error.code === "secure_context_required")
  ) {
    return "reason" in error && error.reason === "insecure_context"
      ? "Attachments require HTTPS. Open this page over a secure connection."
      : "Attachments require secure browser cryptography. Use a supported browser over HTTPS.";
  }
  if (error instanceof OpenGeniApiContractMismatchError) {
    return "This page is out of date. Reload it before trying again.";
  }
  if (error instanceof OpenGeniStreamError) {
    return "The live connection could not be restored. Refresh to check the latest state.";
  }
  return fallback;
}

export function isAbortError(error: unknown): boolean {
  return (
    (isDomException(error) && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/**
 * Transient conditions worth a reconnect: network-level failures (`fetch`
 * rejects with `TypeError`) and HTTP statuses that signal a temporary server
 * or contention condition. Auth/validation failures (401/403/404/...) are
 * permanent and surface to the caller instead.
 */
export function isRetryableStreamError(error: unknown): boolean {
  if (error instanceof OpenGeniApiError) return error.retryable;
  return error instanceof TypeError;
}
