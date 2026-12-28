const GMAIL_PROVIDER_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
  "backendError",
  "internalError",
  "insufficientPermissions",
  "domainPolicy",
  "authError",
  "notFound",
  "invalidArgument",
  "failedPrecondition",
]);

export function gmailProviderReason(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const errors = (payload as { error?: { errors?: Array<{ reason?: unknown }> } }).error?.errors;
  const reason = Array.isArray(errors)
    ? errors.find(
        (item) => typeof item?.reason === "string" && GMAIL_PROVIDER_REASONS.has(item.reason),
      )?.reason
    : undefined;
  return typeof reason === "string" ? reason : undefined;
}

export function gmailRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) && milliseconds >= 0
    ? Math.min(milliseconds, 86_400_000)
    : undefined;
}

/** Whether a change answered with this status may still have been made. A 408
 * is no refusal: a gateway also sends it after passing the change on. */
export function gmailOutcomeUncertain(status: number): boolean {
  return status >= 500 || status === 408;
}

export function gmailProviderError(status: number, payload: unknown): string {
  const reason = gmailProviderReason(payload);
  const explanation =
    reason === "insufficientPermissions"
      ? "The current grant does not permit this operation."
      : reason === "domainPolicy"
        ? "The account's Google policy prevents this operation."
        : (reason && /LimitExceeded|quotaExceeded/.test(reason)) || status === 429
          ? "Gmail rate or quota limit reached. Retry after the indicated delay."
          : status === 401
            ? "Gmail authentication must be renewed."
            : status === 403
              ? "Gmail refused access. The response does not establish a missing scope."
              : status === 404
                ? "The selected resource is unavailable."
                : status === 400
                  ? "Gmail rejected the request. Check the supplied values."
                  : status >= 500
                    ? "Gmail is temporarily unavailable."
                    : "Gmail rejected the operation.";
  return `Gmail REST request failed (${status}): ${explanation}${reason ? ` (${reason})` : ""}`;
}

export function safeErrorMessage(error: unknown): string {
  if (
    error instanceof GmailRestInputError ||
    error instanceof GmailRestProviderError ||
    error instanceof GmailRestAuthError
  )
    return error.message;
  return "Gmail REST tool failed";
}

export function safeProviderTransportMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "TimeoutError") return "request timed out";
  return "provider transport failed";
}

export function canonicalUrl(value: string): string | null {
  try {
    const url = new URL(value);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/u, "") || "/";
    return url.toString();
  } catch {
    return null;
  }
}

export function safeIdentity(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/gu, "-").slice(0, 80) || "gmail";
}

export class GmailRestInputError extends Error {}

/** Shared MCP uncertainty code preserves the gateway/connector journal outcome. */
export class GmailRestOutcomeUnknownError extends Error {
  readonly code = 40_102;
  readonly connectorActionOutcome = "uncertain";
  readonly retryable = false;
}

export class GmailRestProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(
    message: string,
    readonly status?: number,
    reason?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.code =
      status === 401
        ? "authentication_required"
        : status === 429 || (reason && /LimitExceeded|quotaExceeded/.test(reason))
          ? "rate_limited"
          : status === 403
            ? "access_denied"
            : status === 404
              ? "not_found"
              : status === 400
                ? "invalid_input"
                : "provider_unavailable";
    this.retryable = this.code === "rate_limited" || status === undefined || status >= 500;
  }
}

export class GmailRestAuthError extends Error {}

/** Only used for the trusted local Gmail bridge's durable connector settlement. */
export function gmailRestResultOutcome(output: unknown): "not_executed" | "uncertain" | null {
  const result = output as {
    isError?: boolean;
    structuredContent?: { error?: { connectorActionOutcome?: string; outcomeUnknown?: boolean } };
  } | null;
  if (result?.isError !== true) return null;
  const error = result.structuredContent?.error;
  return error?.outcomeUnknown === true
    ? "uncertain"
    : error?.connectorActionOutcome === "not_executed"
      ? "not_executed"
      : null;
}
