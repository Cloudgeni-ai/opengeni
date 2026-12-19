/** Production Opengeni API, used when neither `--base-url` nor `OPENGENI_BASE_URL` is set. */
export const DEFAULT_OPENGENI_BASE_URL = "https://app.opengeni.ai";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ApiClientOptions = {
  baseUrl: string;
  apiKey: string;
  fetch: FetchLike;
  userAgent: string;
};

/**
 * A failed API request with the server's error code and message when it sent
 * one. `code` is the most specific code: the envelope's `details.code` (for
 * example `agent_managed_in_console`) when present, else its `code` (for
 * example `conflict`), which stays in `envelopeCode`.
 * `permission` is the permission a 403 `missing_permission` names
 * (`details.permission`), when the server sent one.
 */
export class CliApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly envelopeCode: string | undefined;
  readonly permission: string | undefined;

  constructor(
    status: number,
    code: string | undefined,
    message: string,
    envelopeCode: string | undefined = code,
    permission: string | undefined = undefined,
  ) {
    super(message);
    this.name = "CliApiError";
    this.status = status;
    this.code = code;
    this.envelopeCode = envelopeCode;
    this.permission = permission;
  }
}

/** A permission name as the API spells them (`agents:read`, `variable-sets:list`). */
const PERMISSION_NAME = /^[a-z][a-z0-9_-]*:[a-z0-9_-]+$/u;
/** An error code as the API spells them (`missing_permission`, `forbidden`). */
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,100}$/u;

/**
 * Server text made safe for one terminal line: control, line-break and
 * bidirectional-override characters become spaces, so a proxy's HTML page or
 * escape sequences can't break the one-line-per-agent output or reach the
 * terminal (or a CI runner's workflow commands).
 */
function oneLine(text: string): string {
  const line = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  // By code point, so an emoji at the cut isn't split in half.
  return Array.from(line).slice(0, 300).join("");
}

/**
 * Reads the API's error envelope
 * (`{ error: { code, message, details: { code, permission } } }`) leniently.
 */
export function decodeError(status: number, body: string): CliApiError {
  let code: string | undefined;
  let envelopeCode: string | undefined;
  let message: string | undefined;
  let permission: string | undefined;
  try {
    const decoded = JSON.parse(body) as Record<string, unknown>;
    const nested =
      decoded.error && typeof decoded.error === "object"
        ? (decoded.error as Record<string, unknown>)
        : decoded;
    if (typeof nested.code === "string") envelopeCode = nested.code;
    else if (typeof decoded.error === "string") envelopeCode = decoded.error;
    if (envelopeCode !== undefined && !ERROR_CODE.test(envelopeCode)) envelopeCode = undefined;
    const details =
      nested.details && typeof nested.details === "object"
        ? (nested.details as Record<string, unknown>)
        : undefined;
    code =
      typeof details?.code === "string" && ERROR_CODE.test(details.code)
        ? details.code
        : envelopeCode;
    if (
      details?.code === "missing_permission" &&
      typeof details.permission === "string" &&
      PERMISSION_NAME.test(details.permission)
    ) {
      permission = details.permission;
    }
    if (typeof nested.message === "string") message = oneLine(nested.message) || `HTTP ${status}`;
  } catch {
    // Not JSON; fall through to the status line.
  }
  return new CliApiError(
    status,
    code,
    message ?? (oneLine(body) || `HTTP ${status}`),
    envelopeCode,
    permission,
  );
}

/** Sends one JSON request to the Opengeni API and returns the decoded body. */
export async function requestJson<T>(
  options: ApiClientOptions,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await options.fetch(`${options.baseUrl.replace(/\/+$/u, "")}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        accept: "application/json",
        "user-agent": options.userAgent,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new CliApiError(
      0,
      "network_error",
      `cannot reach ${options.baseUrl} (${(error as Error).message}).`,
    );
  }
  const text = await response.text();
  if (!response.ok) throw decodeError(response.status, text);
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new CliApiError(
      response.status,
      "invalid_response",
      "the API returned a response that is not JSON.",
    );
  }
}
