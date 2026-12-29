import { CODEX_TRANSPORT_ERROR_HEADER, MAX_CODEX_ERROR_BODY_BYTES } from "./transport-headers";
import { CODEX_USAGE_LIMIT_ERROR_TYPE } from "./usage-limit";

/**
 * Buffer a non-OK codex Response and re-emit it as a clean `application/json`
 * Response so the SDK can reconstruct `error.error` from the body. A 429 usage
 * cap (`error.type === "usage_limit_reached"`) is a HARD limit, not transient
 * backpressure, so we pin `x-should-retry: false` to stop the SDK retrying it.
 * Reading the body here also drains the socket of a discarded 401 (no leak).
 */
export async function bufferCodexErrorResponse(res: Response): Promise<Response> {
  const { text: bodyText, truncated } = await readBoundedResponseText(
    res,
    MAX_CODEX_ERROR_BODY_BYTES,
  );
  const headers = new Headers(res.headers);
  headers.set("content-type", "application/json");
  headers.set(CODEX_TRANSPORT_ERROR_HEADER, "1");
  headers.delete("content-length"); // body re-serialized
  headers.delete("content-encoding"); // text() already decoded any gzip
  let errorType: string | undefined;
  let responseBody = bodyText;
  try {
    const parsed = JSON.parse(bodyText) as { error?: { type?: unknown }; detail?: unknown };
    errorType = typeof parsed.error?.type === "string" ? parsed.error.type : undefined;
    // Codex also returns FastAPI's { detail: string } envelope. The OpenAI SDK
    // reads only error.message, otherwise replacing this useful explanation
    // with "status code (no body)". Retain the original fields and exact text.
    if (parsed.error === undefined && typeof parsed.detail === "string") {
      responseBody = JSON.stringify({ ...parsed, error: { message: parsed.detail } });
    }
  } catch {
    /* non-JSON error body — leave as-is, no retry-header override */
  }
  if (truncated) {
    responseBody = JSON.stringify({
      error: {
        type: "provider_error_body_too_large",
        code: "provider_error_body_too_large",
        message: `The provider returned an error body larger than ${MAX_CODEX_ERROR_BODY_BYTES} bytes`,
      },
    });
    headers.set("x-opengeni-provider-error-truncated", "1");
  }
  if (errorType === CODEX_USAGE_LIMIT_ERROR_TYPE) {
    headers.set("x-should-retry", "false");
  }
  return new Response(responseBody, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (bytes < maxBytes) {
      const next = await reader.read();
      if (next.done) {
        parts.push(decoder.decode());
        return { text: parts.join(""), truncated };
      }
      const remaining = maxBytes - bytes;
      const accepted =
        next.value.byteLength > remaining ? next.value.subarray(0, remaining) : next.value;
      bytes += accepted.byteLength;
      parts.push(decoder.decode(accepted, { stream: true }));
      if (accepted.byteLength !== next.value.byteLength) {
        truncated = true;
        break;
      }
      if (bytes >= maxBytes) {
        // Reaching the hard cap is sufficient to classify the body as
        // oversized. Probing for one more chunk can wait forever when an
        // upstream producer stops emitting without closing its stream.
        truncated = true;
        break;
      }
    }
  } catch {
    truncated = true;
  } finally {
    // Cancellation is advisory cleanup. Some Fetch/Streams implementations do
    // not settle cancel() until the producer exits; never let an oversized
    // provider error hold the request open behind that implementation detail.
    if (truncated) void reader.cancel().catch(() => undefined);
  }
  return { text: parts.join(""), truncated };
}
