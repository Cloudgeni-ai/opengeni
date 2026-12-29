import type { Settings } from "@opengeni/config";
import {
  type OAuthProviderError,
  type OAuthProviderRefusal,
  oauthProviderError,
} from "@opengeni/contracts/connect";
import { errorMessage } from "@opengeni/contracts/values";
import {
  DestinationPolicyError,
  type McpOAuthMetadataFetchResult,
  OAUTH_MAX_RESPONSE_BYTES,
  RequestDeadlineError,
  pinnedFetch,
  readResponseJsonBounded,
} from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "../../http/api-error";
import { oauthEndpointUrl } from "./endpoints";

export const OAUTH_START_DEADLINE_MS = 15_000;

export type OAuthStartStage =
  | "connection_lookup"
  | "mcp_challenge"
  | "protected_resource_metadata"
  | "authorization_server_metadata"
  | "client_registration"
  | "state_persist";

export class OAuthStartStageError extends Error {
  constructor(
    readonly stage: OAuthStartStage,
    readonly reason: string,
    readonly cause: unknown,
  ) {
    super(errorMessage(cause));
    this.name = "OAuthStartStageError";
  }
}

export class OAuthMetadataUpstreamError extends Error {
  constructor(readonly upstreamStatus: number) {
    super(`OAuth metadata endpoint returned HTTP ${upstreamStatus}`);
    this.name = "OAuthMetadataUpstreamError";
  }
}

/**
 * The provider refused a setup request with an OAuth error. Carries the
 * provider's bounded `error` and `error_description` and their plain meaning,
 * so the connect dialog can say why instead of a generic failure.
 */
export class OAuthProviderRefusalError extends HTTPException {
  constructor(
    message: string,
    readonly providerError: OAuthProviderError | null,
    readonly refusal: OAuthProviderRefusal | null,
    // 422 for a refusal; 502 or 429 when the provider failed or is busy, so
    // the error says a retry may help.
    status: 422 | 429 | 502 = 422,
  ) {
    super(status, { message });
    this.name = "OAuthProviderRefusalError";
  }
}

export class OAuthStartDeadline {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(timeoutMs: number) {
    this.signal = this.controller.signal;
    this.timer = setTimeout(() => this.controller.abort(), timeoutMs);
    this.timer.unref?.();
  }

  async run<T>(stage: OAuthStartStage, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.signal.aborted) {
      throw new OAuthStartStageError(stage, "timeout", new RequestDeadlineError(stage));
    }
    let removeAbortListener = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () =>
        reject(new OAuthStartStageError(stage, "timeout", new RequestDeadlineError(stage)));
      this.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => this.signal.removeEventListener("abort", onAbort);
    });
    try {
      return await Promise.race([operation(this.signal), aborted]);
    } catch (error) {
      if (error instanceof OAuthStartStageError) throw error;
      if (this.signal.aborted || error instanceof RequestDeadlineError) {
        throw new OAuthStartStageError(stage, "timeout", error);
      }
      throw new OAuthStartStageError(stage, oauthStartFailureReason(error), error);
    } finally {
      removeAbortListener();
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

export async function fetchOAuthMetadata(
  url: string,
  settings: Settings,
  signal: AbortSignal,
): Promise<McpOAuthMetadataFetchResult> {
  const response = await fetchOAuth(url, settings, {
    headers: { accept: "application/json" },
    signal,
  });
  if (response.status === 404 || response.status === 410) {
    await cancelResponseBody(response);
    return { status: "absent", url, httpStatus: response.status };
  }
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new OAuthMetadataUpstreamError(response.status);
  }
  const payload = await readResponseJsonBounded<unknown>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OAuth metadata response",
    { signal },
  );
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("OAuth metadata response was not a JSON object");
  }
  return {
    status: "present",
    url,
    document: payload as Record<string, unknown>,
  };
}

export function oauthStartFailureReason(error: unknown): string {
  if (error instanceof RequestDeadlineError) return "timeout";
  if (error instanceof DestinationPolicyError) return error.reason;
  if (error instanceof OAuthMetadataUpstreamError) {
    return `upstream_http_${error.upstreamStatus}`;
  }
  if (error instanceof HTTPException) return `http_${error.status}`;
  if (error instanceof SyntaxError) return "invalid_response";
  return "request_failed";
}

export function oauthStartApiError(error: OAuthStartStageError): ApiHttpError {
  const timeout = error.reason === "timeout";
  const metadataUpstream = error.cause instanceof OAuthMetadataUpstreamError ? error.cause : null;
  const providerRefusal = error.cause instanceof OAuthProviderRefusalError ? error.cause : null;
  const status = timeout
    ? 408
    : metadataUpstream
      ? 502
      : error.cause instanceof HTTPException
        ? error.cause.status
        : 422;
  return new ApiHttpError(status, {
    code: timeout || status >= 500 || status === 429 ? "upstream_unavailable" : "validation_failed",
    retryable:
      timeout ||
      status === 429 ||
      (metadataUpstream
        ? metadataUpstream.upstreamStatus === 429 || metadataUpstream.upstreamStatus >= 500
        : status >= 500),
    message: timeout
      ? oauthStartTimeoutMessage(error.stage)
      : metadataUpstream
        ? `OAuth provider returned HTTP ${metadataUpstream.upstreamStatus} during ${oauthStartStageLabel(error.stage)}.`
        : error.cause instanceof HTTPException
          ? error.cause.message
          : `Connection setup failed during ${oauthStartStageLabel(error.stage)}.`,
    details: {
      oauthStage: error.stage,
      oauthReason: error.reason,
      // The provider's own reason, so the connect dialog can say why.
      ...(providerRefusal?.refusal ? { providerRefusal: providerRefusal.refusal } : {}),
      ...(providerRefusal?.providerError
        ? {
            providerError: providerRefusal.providerError.error,
            ...(providerRefusal.providerError.description
              ? { providerErrorDescription: providerRefusal.providerError.description }
              : {}),
          }
        : {}),
    },
  });
}

function oauthStartTimeoutMessage(stage: OAuthStartStage): string {
  return `Connection setup timed out during ${oauthStartStageLabel(stage)}. Try again.`;
}

function oauthStartStageLabel(stage: OAuthStartStage): string {
  switch (stage) {
    case "connection_lookup":
      return "connection lookup";
    case "mcp_challenge":
      return "MCP authorization discovery";
    case "protected_resource_metadata":
      return "protected-resource discovery";
    case "authorization_server_metadata":
      return "authorization-server discovery";
    case "client_registration":
      return "OAuth client registration";
    case "state_persist":
      return "OAuth state persistence";
  }
}

export type OAuthPublicErrorFields = {
  errorClass: "OAuthOperationError";
  errorCode: "oauth_operation_failed";
  status?: number;
  origin: "oauth";
};

/** Allowlisted projection for public telemetry; canonical OAuth errors stay exact. */
export function oauthPublicErrorFields(error: unknown): OAuthPublicErrorFields {
  const fields: OAuthPublicErrorFields = {
    errorClass: "OAuthOperationError",
    errorCode: "oauth_operation_failed",
    origin: "oauth",
  };
  try {
    const rawStatus =
      error instanceof HTTPException
        ? error.status
        : error && typeof error === "object"
          ? ((error as { status?: unknown; statusCode?: unknown }).status ??
            (error as { statusCode?: unknown }).statusCode)
          : undefined;
    const status = Number(rawStatus);
    if (Number.isInteger(status) && status >= 100 && status <= 599) fields.status = status;
  } catch {
    // Public telemetry is best-effort. A hostile getter/proxy must never
    // replace the exact OAuth failure with a projection failure.
  }
  return fields;
}

export async function oauthErrorFromResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<string | null> {
  return (
    (await readOAuthProviderError(response, "OAuth token error response", signal))?.error ?? null
  );
}

/**
 * The provider's OAuth error (`error`, `error_description`) from a failed
 * response, read within the OAuth response bound, or null when the body is not
 * an OAuth error JSON object. Always consumes or cancels the body.
 */
export async function readOAuthProviderError(
  response: Response,
  label: string,
  signal?: AbortSignal,
): Promise<OAuthProviderError | null> {
  const contentType = response.headers.get("content-type") ?? "";
  // application/json and +json types such as application/problem+json.
  if (!/^application\/(?:[\w.-]+\+)?json\b/iu.test(contentType.trim())) {
    await cancelResponseBody(response);
    return null;
  }
  // Consume the original response, not a clone. The pinned transport owns a
  // per-response dispatcher, so leaving the original body unread would retain
  // its socket pool after an error response.
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    label,
    { ...(signal ? { signal } : {}) },
  ).catch(() => null);
  return oauthProviderError(payload);
}

export async function fetchOAuth(
  rawUrl: string,
  settings: Settings,
  init: RequestInit = {},
  hop = 0,
): Promise<Response> {
  let response: Response;
  try {
    const endpoint = oauthEndpointUrl(rawUrl, settings, "OAuth endpoint");
    response = await pinnedFetch(endpoint, init, settings, {
      label: "OAuth discovery",
      requireHttpsOutsideLocalTest: true,
    });
  } catch (error) {
    if (error instanceof DestinationPolicyError) {
      throw new HTTPException(422, { message: error.message });
    }
    throw error;
  }
  if (response.status < 300 || response.status >= 400) {
    return response;
  }
  // Discovery is the only redirectable OAuth traffic. Replaying a token
  // exchange, dynamic registration, or authenticated MCP request would send
  // its body and/or credential headers to a provider-controlled Location.
  // Keep this allowlist deliberately narrow so future credential headers fail
  // closed instead of silently becoming redirectable.
  if (!oauthRequestMayFollowRedirect(init)) {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth credential-bearing requests may not follow redirects",
    });
  }
  if (hop >= 3) {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth fetch exceeded maximum redirect hops",
    });
  }
  const location = response.headers.get("location");
  if (!location) {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth fetch redirect was missing Location",
    });
  }
  let nextUrl: string;
  try {
    nextUrl = new URL(location, rawUrl).toString();
  } catch {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth fetch redirect Location was invalid",
    });
  }
  await cancelResponseBody(response);
  return await fetchOAuth(nextUrl, settings, init, hop + 1);
}

function oauthRequestMayFollowRedirect(init: RequestInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  if ((method !== "GET" && method !== "HEAD") || init.body != null) {
    return false;
  }
  const headers = new Headers(init.headers);
  return [...headers.keys()].every((name) => name === "accept");
}

export async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}
