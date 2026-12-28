const CHECKS_PER_LIMIT = 4;

/** Close a response nobody will read. */
export function discardResponseBody(body: unknown): void {
  if (!body || typeof body !== "object") return;
  if ("destroy" in body && typeof body.destroy === "function") {
    body.destroy();
  } else if ("cancel" in body && typeof body.cancel === "function") {
    (body.cancel() as Promise<void>).catch(() => undefined);
  }
}

export interface FollowedRead {
  /** Ends the request when the read is given up. */
  readonly signal: AbortSignal;
  /** The body's chunks, each one counting as progress. */
  follow<T>(body: AsyncIterable<T>): AsyncIterable<T>;
}

/** Run a read and fail it with `stalledError` once nothing has arrived for
 * `limitMs`, at most a quarter later. There is no limit on the whole read. The
 * caller gets its answer even when the request itself never ends. */
export async function failWhenStalled<T>(
  limitMs: number,
  work: (read: FollowedRead) => Promise<T>,
  stalledError: (limitMs: number) => Error,
): Promise<T> {
  const request = new AbortController();
  let checksWithoutProgress = 0;
  let received: unknown;
  const read: FollowedRead = {
    signal: request.signal,
    async *follow(body) {
      received = body;
      // The body arrived after the read was given up: nobody will read it.
      if (request.signal.aborted) discardResponseBody(body);
      request.signal.throwIfAborted();
      checksWithoutProgress = 0;
      for await (const chunk of body) {
        checksWithoutProgress = 0;
        yield chunk;
      }
    },
  };
  let check: ReturnType<typeof setInterval> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    // Several checks instead of one timer: when this process was too busy to
    // receive anything, the waiting chunks are read between two checks.
    check = setInterval(() => {
      checksWithoutProgress += 1;
      // The first check can come right after the last chunk, so it doesn't count.
      if (checksWithoutProgress <= CHECKS_PER_LIMIT) return;
      const error = stalledError(limitMs);
      reject(error);
      request.abort(error);
      discardResponseBody(received);
    }, limitMs / CHECKS_PER_LIMIT);
  });
  try {
    return await Promise.race([work(read), stalled]);
  } finally {
    clearInterval(check);
  }
}
