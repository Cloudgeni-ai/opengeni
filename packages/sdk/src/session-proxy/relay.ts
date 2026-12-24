import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_BROWSER_RESPONSE_HEADERS,
  OPENGENI_SESSION_CHAT_ACCEPT,
} from "../types";
import { warnRejectedApiKey } from "./rejections";

/**
 * Request headers the browser's own request may carry to Opengeni: content
 * negotiation, stream resume, ranges, conditional reads, and Opengeni's own
 * request metadata (chat scope, correlation, voice chunk facts). Never cookies,
 * credentials or attribution: the relay alone decides who is acting.
 */
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "range",
  "if-none-match",
  "if-match",
  "if-modified-since",
  "x-opengeni-session-id",
  "x-opengeni-correlation-id",
  "x-opengeni-chunk-sha256",
  "x-opengeni-chunk-start-milliseconds",
  "x-opengeni-chunk-duration-milliseconds",
] as const;

/** Response headers relayed besides Opengeni's own `x-opengeni-*` metadata. */
const RELAYED_RESPONSE_HEADERS = [
  ...OPENGENI_BROWSER_RESPONSE_HEADERS,
  "cross-origin-resource-policy",
] as const;

/** The browser's neutral request headers. */
export function forwardedHeaders(request: Request, jsonBody: boolean): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (jsonBody) headers.set("content-type", "application/json");
  // A browser cannot opt back into the legacy full-configuration response.
  // Accept already crosses older CORS hosts; don't introduce a new request header.
  const accept = headers.get("accept");
  if (!accept?.split(",").some((value) => value.trim() === OPENGENI_SESSION_CHAT_ACCEPT)) {
    headers.set(
      "accept",
      accept ? `${accept}, ${OPENGENI_SESSION_CHAT_ACCEPT}` : OPENGENI_SESSION_CHAT_ACCEPT,
    );
  }
  return headers;
}

/**
 * Opengeni's answer, errors included, with neutral headers only. Bytes the
 * relay serves from the product's origin never run as a page there: they keep
 * Opengeni's own content security policy, else a sandboxing one.
 */
export function relayResponse(
  upstream: Response,
  heartbeatMs: number | undefined,
  rejectedKeyNotice: { sent: boolean },
): Response {
  if (upstream.status === 401) warnRejectedApiKey(upstream, rejectedKeyNotice);
  const headers = new Headers({ "Cache-Control": "no-store" });
  headers.set("Access-Control-Expose-Headers", OPENGENI_BROWSER_RESPONSE_HEADERS.join(", "));
  for (const name of RELAYED_RESPONSE_HEADERS) {
    // The relay deliberately does not claim the upstream server's contract.
    if (name === OPENGENI_API_CONTRACT_HEADER) continue;
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-opengeni-") && lower !== OPENGENI_API_CONTRACT_HEADER) {
      headers.set(name, value);
    }
  });
  headers.set(
    "Content-Security-Policy",
    upstream.headers.get("content-security-policy") ?? "sandbox",
  );
  headers.set("X-Content-Type-Options", "nosniff");
  const status = upstream.status;
  if (status === 204 || status === 205 || status === 304 || upstream.body === null) {
    return new Response(null, { status, headers });
  }
  if (/^text\/event-stream\b/i.test(upstream.headers.get("content-type") ?? "")) {
    headers.set("Cache-Control", "no-cache, no-transform");
    headers.delete("content-length");
    return new Response(
      heartbeatMs === undefined ? upstream.body : withHeartbeat(upstream.body, heartbeatMs),
      { status, headers },
    );
  }
  return new Response(upstream.body, { status, headers });
}

const HEARTBEAT = new TextEncoder().encode(": ping\n\n");

/**
 * An event stream with a comment line between events every `heartbeatMs`, so
 * hosts and intermediaries with short idle timeouts keep a quiet stream open.
 * Comments go only between whole events, never inside one.
 */
export function withHeartbeat(
  body: ReadableStream<Uint8Array>,
  heartbeatMs: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  // The last bytes sent, to tell whether the stream is between events.
  let tail: number[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => {
        if (!betweenEvents(tail)) return;
        try {
          controller.enqueue(HEARTBEAT);
        } catch {
          stop();
        }
      }, heartbeatMs);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          stop();
          controller.close();
          return;
        }
        if (value.byteLength > 0) {
          tail = [...tail, ...value.subarray(Math.max(0, value.byteLength - 4))].slice(-4);
          controller.enqueue(value);
        }
      } catch (error) {
        stop();
        controller.error(error);
      }
    },
    async cancel(reason) {
      stop();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/** Whether the bytes so far end an event (a blank line), or nothing was sent yet. */
function betweenEvents(tail: readonly number[]): boolean {
  if (tail.length === 0) return true;
  const end = tail.slice(-2);
  if (end.length === 2 && end[0] === 10 && end[1] === 10) return true; // \n\n
  if (end.length === 2 && end[0] === 13 && end[1] === 13) return true; // \r\r
  return tail.length === 4 && tail[0] === 13 && tail[1] === 10 && tail[2] === 13 && tail[3] === 10;
}
