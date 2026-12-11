/**
 * Options for a request to a speech provider that can legitimately run for
 * minutes before the answer starts.
 *
 * Bun's `fetch` gives up on a connection that has been quiet for about five
 * minutes and throws "TimeoutError: The operation timed out.". That limit is
 * separate from the request's AbortSignal, which cannot lengthen it, so a long
 * transcription was cut off well before the caller's own timeout and looked
 * like a network failure. Bun's `timeout: false` turns its limit off, leaving
 * the caller's AbortSignal to decide when a request has taken too long. Other
 * runtimes ignore the extra option.
 */
export function longProviderRequest(init: RequestInit): RequestInit {
  const request: RequestInit & { timeout: false } = { ...init, timeout: false };
  return request;
}
