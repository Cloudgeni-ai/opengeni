/**
 * Internal provenance marker copied onto buffered non-OK Codex responses.
 * OpenAI's APIError preserves response headers, which lets the worker
 * distinguish a model-provider refusal from an unrelated sandbox/MCP HTTP
 * error that happened during the same Codex turn.
 */
export const CODEX_TRANSPORT_ERROR_HEADER = "x-opengeni-codex-transport-error";

/** Internal transport handoff; always removed before network I/O. */
export const CODEX_REQUEST_BODY_NORMALIZED_HEADER = "x-opengeni-request-body-normalized";

export const REPLAYABLE_REQUEST_BODY_FACTORY = Symbol.for(
  "opengeni.replayable-request-body-factory",
);

export type ReplayableRequestInit = RequestInit & {
  [REPLAYABLE_REQUEST_BODY_FACTORY]?: () => ReadableStream<Uint8Array>;
};

/** Internal resolved-model handoff; always removed before network I/O. */
export const CODEX_REQUEST_MODEL_HEADER = "x-opengeni-request-model";

/** Internal durable request-identity handoff; always removed before network I/O. */
export const CODEX_REQUEST_ID_HEADER = "x-opengeni-request-id";

/** Internal original response-mode handoff; always removed before network I/O. */
export const CODEX_REQUEST_CALLER_STREAM_HEADER = "x-opengeni-request-caller-stream";

export const MAX_CODEX_ERROR_BODY_BYTES = 64 * 1024;

function headersCarryCodexTransportMarker(headers: unknown): boolean {
  if (!headers || typeof headers !== "object") return false;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    return getter.call(headers, CODEX_TRANSPORT_ERROR_HEADER) === "1";
  }
  const record = headers as Record<string, unknown>;
  return (
    record[CODEX_TRANSPORT_ERROR_HEADER] === "1" ||
    record[CODEX_TRANSPORT_ERROR_HEADER.toLowerCase()] === "1"
  );
}

/** True only for an error produced from this Codex transport's non-OK response. */
export function isCodexTransportError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const value = current as Record<string, unknown>;
    if (headersCarryCodexTransportMarker(value.headers)) return true;
    current = value.cause;
  }
  return false;
}
