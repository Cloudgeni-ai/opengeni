import { domException } from "../dom-compat";
import {
  OpenGeniAllowanceExhaustedError,
  OpenGeniApiContractMismatchError,
  OpenGeniApiError,
  OpenGeniSessionUsageLimitReachedError,
  OpenGeniSetupError,
  allowanceExhaustedFields,
  sessionUsageLimitReachedFields,
} from "../errors";
import { invalidApiResponseError } from "../read-retry";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_CORRELATION_HEADER,
} from "../types";
import { readBoundedResponseBytes } from "./downloads";
import type { FetchResponse, OpenGeniRequestOptions } from "./options";

export function assertApiContractResponse(response: FetchResponse, strict: boolean): void {
  if (!strict) return;
  const actual = response.headers.get(OPENGENI_API_CONTRACT_HEADER);
  if (actual && actual !== OPENGENI_API_CONTRACT_REVISION) {
    throw new OpenGeniApiContractMismatchError(OPENGENI_API_CONTRACT_REVISION, actual);
  }
}

const API_ERROR_MAX_BYTES = 16 * 1024;

/** Browsers refuse a `keepalive` request once 64 KiB of them are under way. */
const KEEPALIVE_BODY_MAX_BYTES = 60_000;

export function fitsKeepalive(body: string | undefined): boolean {
  return (
    body === undefined || new TextEncoder().encode(body).byteLength <= KEEPALIVE_BODY_MAX_BYTES
  );
}

export function requestAbortSignal(options: OpenGeniRequestOptions): {
  signal: AbortSignal | undefined;
  dispose: () => void;
} {
  const timeoutMs = options.timeoutMs ?? 0;
  if (timeoutMs <= 0) {
    return { signal: options.signal, dispose: () => undefined };
  }
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    onCallerAbort();
  } else {
    options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(domException("Request timed out", "TimeoutError")),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

export async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) {
    throw signal.reason ?? domException("Request aborted", "AbortError");
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? domException("Request aborted", "AbortError"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (cause) => {
        cleanup();
        reject(cause);
      },
    );
  });
}

type ApiErrorRequestContext = {
  method: string;
  correlationId?: string | undefined;
};

export async function apiErrorFromResponse(
  response: FetchResponse,
  context: ApiErrorRequestContext,
): Promise<OpenGeniApiError> {
  const body = await readBoundedJsonErrorBody(response);
  const ErrorType = allowanceExhaustedFields(body)
    ? OpenGeniAllowanceExhaustedError
    : sessionUsageLimitReachedFields(body)
      ? OpenGeniSessionUsageLimitReachedError
      : OpenGeniApiError;
  const error = new ErrorType(response.status, body, {
    correlationId: response.headers.get(OPENGENI_CORRELATION_HEADER) ?? context.correlationId,
    mutation: isMutationMethod(context.method),
  });
  return error.status >= 400 &&
    error.status < 500 &&
    (error.code === "SESSION_TENANCY_NOT_ACTIVATED" || error.code === "OPENGENI_SETUP_REQUIRED")
    ? new OpenGeniSetupError(error)
    : error;
}

export async function assertJsonResponse(
  response: FetchResponse,
  context: ApiErrorRequestContext,
): Promise<void> {
  if (isJsonContentType(response.headers.get("content-type"))) return;
  await cancelResponseBody(response, "unexpected non-JSON API response");
  throw invalidApiResponseError("", {
    code: "upstream_unavailable",
    retryable: true,
    correlationId: response.headers.get(OPENGENI_CORRELATION_HEADER) ?? context.correlationId,
    outcomeUnknown: isMutationMethod(context.method),
    displayMessage: "The workspace is temporarily unavailable — retry.",
  });
}

async function readBoundedJsonErrorBody(response: FetchResponse): Promise<string> {
  if (!isJsonContentType(response.headers.get("content-type"))) {
    await cancelResponseBody(response, "discarding API error body");
    return "";
  }
  if (Number(response.headers.get("content-length")) > API_ERROR_MAX_BYTES) {
    await cancelResponseBody(response, "discarding API error body");
    return "";
  }
  try {
    return new TextDecoder().decode(
      await readBoundedResponseBytes(response, API_ERROR_MAX_BYTES, null),
    );
  } catch {
    return "";
  }
}

function isJsonContentType(value: string | null): boolean {
  return /^(application\/json|[^;]+\+json)\s*(;|$)/i.test(value ?? "");
}

export function isMutationMethod(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

export function mutationTransportError(correlationId: string): OpenGeniApiError {
  return new OpenGeniApiError(0, "", {
    code: "network_error",
    retryable: true,
    correlationId,
    outcomeUnknown: true,
    mutation: true,
    displayMessage: "The request could not be confirmed — reconcile before retrying.",
  });
}

export async function cancelResponseBody(response: FetchResponse, reason: string): Promise<void> {
  await response.body?.cancel(reason).catch(() => undefined);
}
