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
 * `missing` lists the ids a 422 `workspace_not_found` names
 * (`details.missing`), when the server sent them.
 */
export class CliApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly envelopeCode: string | undefined;
  readonly permission: string | undefined;
  readonly missing: string[] | undefined;

  constructor(
    status: number,
    code: string | undefined,
    message: string,
    envelopeCode: string | undefined = code,
    permission: string | undefined = undefined,
    missing: string[] | undefined = undefined,
  ) {
    super(message);
    this.name = "CliApiError";
    this.status = status;
    this.code = code;
    this.envelopeCode = envelopeCode;
    this.permission = permission;
    this.missing = missing;
  }
}

/** A permission name as the API spells them (`agents:read`, `variable-sets:list`). */
const PERMISSION_NAME = /^[a-z][a-z0-9_-]*:[a-z0-9_-]+$/u;
/** An error code as the API spells them (`missing_permission`, `forbidden`). */
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,100}$/u;
/** An id as the API spells them (a UUID). */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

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
 * (`{ error: { code, message, details: { code, permission, missing } } }`) leniently.
 */
export function decodeError(status: number, body: string): CliApiError {
  let code: string | undefined;
  let envelopeCode: string | undefined;
  let message: string | undefined;
  let permission: string | undefined;
  let missing: string[] | undefined;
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
    if (Array.isArray(details?.missing)) {
      const ids = details.missing
        .filter((id): id is string => typeof id === "string" && UUID.test(id))
        .map((id) => id.toLowerCase());
      if (ids.length > 0) missing = ids.slice(0, 50);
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
    missing,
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

/**
 * One line for a failed request. `purpose` completes "the permission it needs
 * …" for the step that failed, for example "to deploy". A 403 names the
 * permission the server says is missing (`details.permission`); without one
 * (an older server, or a refusal that isn't about a permission) it shows the
 * server's own message rather than guessing. `console_role_required` reaches
 * a key only when it isn't this organization's key (a workspace key, say).
 */
export function apiErrorMessage(
  error: unknown,
  key: string,
  purpose: string,
): { message: string; code?: string; status?: number } {
  if (!(error instanceof CliApiError))
    return { message: (error as Error).message ?? String(error) };
  const base = { ...(error.code ? { code: error.code } : {}), status: error.status };
  if (error.code === "agent_managed_in_console") {
    return {
      ...base,
      message: `'${key}' is managed in Console, so code deploys are refused. Move it back to code in Console (Agent settings) or remove this file.`,
    };
  }
  if (error.status === 401)
    return { ...base, message: "the API key was not accepted (401). Check OPENGENI_API_KEY." };
  if (error.status === 403) {
    const code = error.code ? ` ${error.code}` : "";
    let message: string;
    if (error.permission) {
      message = `the API key lacks the ${error.permission} permission it needs ${purpose} (403${code})`;
    } else if (error.code === "console_role_required") {
      message = `${error.message.replace(/\.$/u, "")}; use an organization API key for this organization (403${code})`;
    } else if (error.message === "HTTP 403") {
      message = `the request was refused (403${code})`;
    } else {
      message = `${error.message} (403${code})`;
    }
    return { ...base, message };
  }
  return {
    ...base,
    message: `${error.message}${error.code ? ` (${error.code})` : ""}${error.status ? ` [HTTP ${error.status}]` : ""}`,
  };
}
