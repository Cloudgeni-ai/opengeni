import { OpenGeniApiError, OpenGeniSetupError } from "../errors";

export class ProxyRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function reject(status: number, code: string, message: string): never {
  throw new ProxyRejection(status, code, message);
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

export function errorJson(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

export const notAllowed = () => errorJson(404, "route_not_allowed", "Not found.");

/** Statuses after which the relay cannot tell whether Opengeni acted. */
export function outcomeUnknown(status: number): boolean {
  return status === 408 || status >= 500;
}

/**
 * The relay always calls Opengeni with the server's own key, so an upstream
 * 401 means that key is wrong, expired or revoked, never that the end user is
 * signed out. Tell the developer once, in the server log, what to fix.
 */
export function warnRejectedApiKey(
  error: OpenGeniApiError | Response,
  notice: { sent: boolean },
): void {
  if (notice.sent) return;
  notice.sent = true;
  const correlationId =
    error instanceof Response
      ? error.headers.get("x-opengeni-correlation-id")
      : error.correlationId;
  console.warn(
    `[@opengeni/sdk] Opengeni rejected the session proxy's API key (401${
      correlationId ? `, reference ${correlationId}` : ""
    }). It may be expired, revoked or mistyped: create a new key in Opengeni under ` +
      "Organization settings > Developer and update OPENGENI_API_KEY on the server.",
  );
}

/** Preserve Opengeni's error envelope so the browser SDK keeps codes, retryability, and outcome facts. */
export function errorResponse(error: unknown, rejectedKeyNotice: { sent: boolean }): Response {
  if (error instanceof ProxyRejection) return errorJson(error.status, error.code, error.message);
  if (error instanceof OpenGeniSetupError) {
    return json(
      {
        error: {
          code: error.code,
          message: error.message,
          retryable: false,
          ...(error.correlationId ? { requestId: error.correlationId } : {}),
        },
      },
      error.status,
    );
  }
  if (error instanceof OpenGeniApiError) {
    if (error.status === 401) warnRejectedApiKey(error, rejectedKeyNotice);
    const status = error.status >= 400 && error.status <= 599 ? error.status : 502;
    // A decoded upstream envelope is forwarded verbatim; the SDK only retains decodable bodies.
    if (error.body) {
      return new Response(error.body, {
        status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    return json(
      {
        error: {
          code: error.code ?? "opengeni_api_error",
          message: error.message,
          retryable: error.retryable,
          outcomeUnknown: error.outcomeUnknown,
          ...(error.correlationId ? { requestId: error.correlationId } : {}),
          ...(error.details ? { details: error.details } : {}),
        },
      },
      status,
    );
  }
  if (error instanceof Error && error.name === "AbortError") {
    return errorJson(499, "aborted", "The request was aborted.");
  }
  // The browser gets no details; the host's server log needs the cause
  // (for example a missing OPENGENI_API_KEY).
  console.error("[@opengeni/sdk] Session proxy request failed:", error);
  return errorJson(500, "proxy_error", "Request could not be completed.");
}
