import { type FetchLike, readResponseJsonBounded } from "@opengeni/network";

export const SLACK_API_BASE = "https://slack.com/api/";

export const SLACK_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

export const SLACK_TIMEOUT_MS = 10_000;

export const MAX_REACTION_CONTEXT_MESSAGES = 15;

export const MAX_PROJECTED_TEXT = 4_000;

export type SlackPayload = Record<string, unknown> & { ok?: unknown; error?: unknown };

export type SlackFilesListPage = { count: number; page: number };

export type SlackBotContext = {
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  sessionId?: string | null;
  scheduledTaskId?: string | null;
};

export type SlackProviderAuthorization = () => Promise<boolean | void>;

export class SlackBotProviderError extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Slack bot request failed: ${safeSlackCode(code)}`);
    this.name = "SlackBotProviderError";
  }
}

export function slackHistoryRateLimited(error: unknown): error is SlackBotProviderError {
  return (
    error instanceof SlackBotProviderError &&
    (error.code === "http_429" || error.code === "rate_limited" || error.code === "ratelimited")
  );
}

/**
 * The post or update ledger already binds this operation id to different
 * request bytes. Raised from the durable claim, before any Slack write, so a
 * caller that knows an earlier release wrote other bytes for the same operation
 * may retry once with those bytes.
 */
export class SlackBotOperationConflictError extends Error {
  constructor(kind: "post" | "update" | "delete") {
    super(`operationId is already bound to a different Slack ${kind} request`);
    this.name = "SlackBotOperationConflictError";
  }
}

export async function slackApiFetch(
  fetchImpl: FetchLike,
  method: string,
  token: string,
  params: Record<string, string>,
) {
  return await slackApiFetchWithHeaders(
    fetchImpl,
    method,
    { authorization: `Bearer ${token}` },
    params,
  );
}

export async function slackApiFetchWithHeaders(
  fetchImpl: FetchLike,
  method: string,
  credentialHeaders: Record<string, string>,
  params: Record<string, string>,
): Promise<{ response: Response; payload: SlackPayload }> {
  if (!/^[a-z]+(?:\.[a-z]+){1,2}$/i.test(method)) {
    throw new Error("invalid Slack API method");
  }
  const url = new URL(method, SLACK_API_BASE);
  const body = new URLSearchParams(params);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        ...credentialHeaders,
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
  } catch {
    throw new SlackBotProviderError("transport_error");
  }
  if (!response.ok) {
    const retryAfterMs = slackRetryAfterMs(response);
    await response.body?.cancel().catch(() => undefined);
    throw new SlackBotProviderError(`http_${response.status}`, retryAfterMs);
  }
  let payload: SlackPayload;
  try {
    payload = await readResponseJsonBounded<SlackPayload>(
      response,
      SLACK_RESPONSE_MAX_BYTES,
      `Slack ${method} response`,
    );
  } catch {
    throw new SlackBotProviderError("invalid_response");
  }
  if (payload.ok !== true) {
    throw new SlackBotProviderError(slackString(payload.error) || "unknown_error");
  }
  return { response, payload };
}

export function slackRetryAfterMs(response: Response): number | null {
  if (response.status !== 429) return null;
  const raw = response.headers.get("retry-after");
  if (!raw || !/^\d+$/.test(raw)) return null;
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds) || seconds < 1) return null;
  return Math.min(seconds, 3_600) * 1_000;
}

export function nullableBoundedSlackString(value: unknown, maxLength: number): string | null {
  const bounded = boundedSlackString(value, maxLength);
  return bounded || null;
}

export function boundedInt(value: number | undefined, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}

export function slackArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function slackRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function slackString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function requiredSlackString(value: unknown, field: string): string {
  const result = slackString(value);
  if (!result || result.length > 256) {
    throw new SlackBotProviderError(`invalid_${field.replaceAll(".", "_")}`);
  }
  return result;
}

export function boundedSlackString(value: unknown, max: number): string {
  return slackString(value).slice(0, max);
}

function safeSlackCode(value: string): string {
  return /^[a-z0-9_.:-]{1,128}$/i.test(value) ? value : "unknown_error";
}

export function safeFailureCode(error: unknown): string {
  if (error instanceof SlackBotProviderError) return safeSlackCode(error.code);
  return "local_validation_failed";
}

export function slackMutationOutcomeMayBeAmbiguous(error: unknown): boolean {
  if (!(error instanceof SlackBotProviderError)) return true;
  if (error.code === "transport_error" || error.code === "invalid_response") return true;
  const httpStatus = /^http_(\d{3})$/u.exec(error.code)?.[1];
  if (!httpStatus) return false;
  const status = Number(httpStatus);
  return status === 408 || status >= 500;
}
