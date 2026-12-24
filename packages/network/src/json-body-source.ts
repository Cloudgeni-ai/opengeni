/** The JSON value each request body stream encodes, by stream identity. */
const sources = new WeakMap<object, unknown>();

/** Record the value a request body stream encodes. Nobody changes it while its request is in flight. */
export function rememberJsonBodySource(body: object, source: unknown): void {
  sources.set(body, source);
}

/**
 * The value a request body stream encodes, when a client recorded it. Lets a
 * transport read the request without consuming the stream or holding a copy.
 * A replaced or wrapped stream is not recognized.
 */
export function jsonBodySource(body: unknown): { source: unknown } | null {
  return body !== null && typeof body === "object" && sources.has(body)
    ? { source: sources.get(body) }
    : null;
}
