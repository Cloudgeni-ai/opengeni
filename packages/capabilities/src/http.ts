import {
  pinnedFetch,
  readResponseBodyBounded,
  ResponseBodyLimitError,
  type FetchLike,
} from "@opengeni/network";

import type { IntegrationTransport, PinnedIntegrationTransportOptions } from "./types";
import { IntegrationInvocationError } from "./types";

export const DEFAULT_INTEGRATION_TIMEOUT_MS = 30_000;
export const DEFAULT_INTEGRATION_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_INTEGRATION_SPEC_BYTES = 8 * 1024 * 1024;
export const MAX_CURATED_INTEGRATION_SPEC_BYTES = 64 * 1024 * 1024;
export const MAX_INTEGRATION_TOOLS = 2_000;

export async function fetchIntegrationSourceDocument(
  transport: IntegrationTransport,
  sourceUrl: string,
  maxBytes = MAX_INTEGRATION_SPEC_BYTES,
): Promise<Uint8Array> {
  const url = new URL(sourceUrl);
  const response = await fetchWithDeadline(
    transport,
    url,
    {
      method: "GET",
      headers: { accept: "application/json, application/yaml, text/yaml, */*;q=0.5" },
    },
    DEFAULT_INTEGRATION_TIMEOUT_MS,
  );
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new IntegrationInvocationError(
      "source_redirect_rejected",
      "Integration source attempted to redirect",
      "failed",
      false,
      response.status,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new IntegrationInvocationError(
      "source_fetch_rejected",
      "Integration source could not be read",
      "failed",
      response.status >= 500,
      response.status,
    );
  }
  return await readCallBody(response, maxBytes, "Integration source", { mutates: false });
}

export function createPinnedIntegrationTransport(
  options: PinnedIntegrationTransportOptions,
): IntegrationTransport {
  return {
    fetch: (input, init) =>
      pinnedFetch(input, init, options.network, {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        label: "Integration request",
        requireHttpsOutsideLocalTest: true,
      }),
  };
}

export function directIntegrationTransport(fetchImpl: FetchLike): IntegrationTransport {
  return { fetch: fetchImpl };
}

export async function fetchWithDeadline(
  transport: IntegrationTransport,
  url: URL,
  init: RequestInit,
  timeoutMs = DEFAULT_INTEGRATION_TIMEOUT_MS,
): Promise<Response> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new RangeError("integration timeout must be between 1 and 120000 milliseconds");
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(init.signal?.reason);
  if (init.signal?.aborted) onAbort();
  else init.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("integration request timed out")),
    timeoutMs,
  );
  try {
    return await transport.fetch(url, {
      ...init,
      signal: controller.signal,
      redirect: "manual",
    });
  } catch {
    const timedOut = controller.signal.aborted && !init.signal?.aborted;
    throw new IntegrationInvocationError(
      timedOut ? "request_timeout" : "request_failed",
      timedOut ? "Integration request timed out" : "Integration request failed",
      requestCouldHaveStarted(init.method) ? "unknown" : "not_started",
      !requestCouldHaveStarted(init.method),
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onAbort);
  }
}

function requestCouldHaveStarted(method: string | undefined): boolean {
  const normalized = (method ?? "GET").toUpperCase();
  return normalized !== "GET" && normalized !== "HEAD" && normalized !== "OPTIONS";
}

export interface IntegrationCallRead {
  /** Whether the call may have changed something at the provider. */
  readonly mutates: boolean;
  /** Whether the reply has no body by definition: its headers describe the one it left out. */
  readonly headersOnly?: boolean;
  /** Longest wait for the next part of the body. A steady download has no deadline. */
  readonly idleTimeoutMs?: number;
  readonly signal?: AbortSignal | undefined;
}

export async function readIntegrationResponse(
  response: Response,
  maxBytes = DEFAULT_INTEGRATION_RESPONSE_BYTES,
  call: IntegrationCallRead = { mutates: false },
): Promise<{ data: unknown; contentType: string; bytes: number }> {
  const body = await readCallBody(response, maxBytes, "Integration response", call);
  const contentType =
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (body.byteLength === 0) return { data: null, contentType, bytes: 0 };
  if (contentType === "application/json" || contentType.endsWith("+json")) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(body);
    try {
      return { data: JSON.parse(text), contentType, bytes: body.byteLength };
    } catch {
      throw new IntegrationInvocationError(
        "response_json_invalid",
        "Integration returned invalid JSON",
        unreadableOutcome(response, call),
        false,
        response.status,
      );
    }
  }
  // UTF-8 stays text, and so does a declared text type. Other bytes (a PDF,
  // an image, an Office file) are returned as base64 rather than as
  // replacement characters, so the content survives for code that decodes
  // or saves it; past a size the result could carry, only their size is.
  const bytes = body.byteLength;
  try {
    return { data: new TextDecoder("utf-8", { fatal: true }).decode(body), contentType, bytes };
  } catch {
    if (TEXT_CONTENT_TYPE.test(contentType)) {
      return { data: new TextDecoder("utf-8", { fatal: false }).decode(body), contentType, bytes };
    }
    if (bytes > MAX_INLINE_BINARY_BYTES) {
      return {
        data: {
          encoding: "omitted",
          message: `Binary content of ${bytes} bytes is larger than the ${MAX_INLINE_BINARY_BYTES}-byte inline limit.`,
        },
        contentType,
        bytes,
      };
    }
    return {
      data: { encoding: "base64", base64: Buffer.from(body).toString("base64") },
      contentType,
      bytes,
    };
  }
}

/**
 * What an answer whose body can't be read says about the call. A change the
 * provider did not refuse may have been made, so it must not look repeatable.
 * A 408 is no refusal: a gateway also sends it after passing the change on.
 */
function unreadableOutcome(response: Response, call: IntegrationCallRead): "failed" | "unknown" {
  const refused = response.status >= 400 && response.status < 500 && response.status !== 408;
  return call.mutates && !refused ? "unknown" : "failed";
}

/** Read a call's body, giving up when no part of it arrives for the idle time. */
async function readCallBody(
  response: Response,
  maxBytes: number,
  label: string,
  call: IntegrationCallRead,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  if (call.headersOnly) {
    await response.body.cancel().catch(() => undefined);
    return new Uint8Array();
  }
  const idleTimeoutMs = call.idleTimeoutMs ?? DEFAULT_INTEGRATION_TIMEOUT_MS;
  const stalled = new AbortController();
  const stall = () => stalled.abort();
  let timer = setTimeout(stall, idleTimeoutMs);
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        clearTimeout(timer);
        timer = setTimeout(stall, idleTimeoutMs);
        controller.enqueue(chunk);
      },
    }),
  );
  try {
    return await readResponseBodyBounded(
      new Response(body, { headers: response.headers }),
      maxBytes,
      label,
      { signal: call.signal ? AbortSignal.any([call.signal, stalled.signal]) : stalled.signal },
    );
  } catch (error) {
    if (error instanceof ResponseBodyLimitError) {
      throw new IntegrationInvocationError(
        "response_too_large",
        `The provider's response is larger than the ${error.maxBytes}-byte limit; ask for less, for example a smaller page or fewer fields`,
        unreadableOutcome(response, call),
        false,
        response.status,
      );
    }
    const timedOut = stalled.signal.aborted && !call.signal?.aborted;
    throw new IntegrationInvocationError(
      timedOut ? "request_timeout" : "request_failed",
      `Integration request ${timedOut ? "timed out" : "failed"} while reading its response`,
      unreadableOutcome(response, call),
      !call.mutates,
      response.status,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Types that are text even when their bytes are not valid UTF-8. */
const TEXT_CONTENT_TYPE = /^text\/|[/+](?:xml|yaml|x-yaml|csv|javascript|x-www-form-urlencoded)$/;
/** Binary bytes returned inline as base64, which grows them by a third. */
export const MAX_INLINE_BINARY_BYTES = 2 * 1024 * 1024;
