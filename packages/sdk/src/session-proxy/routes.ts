/**
 * Default event-stream heartbeat. Bun.serve closes a connection that sends
 * nothing for 10 seconds by default, and Opengeni's own heartbeat is slower.
 */
export const SESSION_PROXY_DEFAULT_HEARTBEAT_MS = 5_000;

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** A Stripe Checkout session id, as the billing routes accept it. */
export const CHECKOUT_SESSION_ID = /^cs_[A-Za-z0-9_]{1,250}$/;

/**
 * A decoded path segment the relay forwards: Opengeni paths carry ids, keys and
 * subject ids (`user:…`), so any text is allowed except empty, dot, separator
 * and control-character segments. Forwarded segments are re-encoded.
 */
const MAX_SEGMENT_LENGTH = 512;

function relayableSegment(decoded: string): boolean {
  return (
    decoded.length > 0 &&
    decoded.length <= MAX_SEGMENT_LENGTH &&
    decoded !== "." &&
    decoded !== ".." &&
    !/[/\\\u0000-\u001f\u007f]/u.test(decoded)
  );
}

/** Methods the relay forwards. */
export const PROXY_METHODS: readonly string[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

/**
 * Chat setup the server owns when `createSession` is set, as
 * `${method} ${route after sessions/{id}}`, or the workspace route.
 */
export const SERVER_OWNED_SESSION_ROUTES: ReadonlySet<string> = new Set([
  "GET configuration",
  "GET model-context",
  "PUT agent",
  "PUT tool-policy",
  "PUT skills",
  "PUT usage-limit",
  "PUT visibility",
  "POST active-sandbox",
  "POST codex-account",
  "POST forks",
]);

/** Without a host policy: no cross-site requests and no cross-site form encodings. */
export function defaultMutationPolicy(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  return !(
    contentType.startsWith("text/plain") ||
    contentType.startsWith("application/x-www-form-urlencoded")
  );
}

export function isChatCompletions(route: readonly string[]): boolean {
  return route.length === 2 && route[0] === "chat" && route[1] === "completions";
}

export function isExactHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.hostname.includes("*") &&
      url.origin === value
    );
  } catch {
    return false;
  }
}

/** Native path segments after the mount prefix, starting at `v1`'s child; null when not a relayed path. */
export function routeSegments(pathname: string, basePath: string | undefined): string[] | null {
  let rest: string;
  if (basePath !== undefined) {
    const prefix = basePath.replace(/\/+$/, "");
    if (!pathname.startsWith(`${prefix}/`)) return null;
    rest = pathname.slice(prefix.length);
  } else {
    const index = pathname.indexOf("/v1/");
    if (index < 0) return null;
    rest = pathname.slice(index);
  }
  const raw = rest.replace(/\/+$/, "").split("/").slice(1);
  if (raw[0] !== "v1" || raw.length < 2) return null;
  const segments: string[] = [];
  for (const part of raw.slice(1)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    // Rejects empty, dot, and encoded-separator segments before any path is built.
    if (!relayableSegment(decoded)) return null;
    segments.push(decoded);
  }
  return segments;
}
