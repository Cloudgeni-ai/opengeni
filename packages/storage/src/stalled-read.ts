import { discardResponseBody } from "./s3-metadata-probe";

/** How long a read may always go without receiving anything. It ends at most a
 * quarter later. */
export const OBJECT_READ_STALL_MS = 60_000;

const CHECKS_PER_LIMIT = 4;

/** Named like a timed-out request, so callers treat it as a store they could
 * not reach. The message never names the object. */
export class ObjectReadStalledError extends Error {
  constructor(limitMs: number) {
    super(`object storage sent nothing for ${limitMs / 1000} seconds`);
    this.name = "TimeoutError";
  }
}

export interface ObjectRead {
  /** Ends the request when the read is given up. */
  readonly signal: AbortSignal;
  /** The body's chunks, each one counting as progress. */
  follow<T>(body: AsyncIterable<T>): AsyncIterable<T>;
}

/** Run a read and fail it once nothing has arrived for `limitMs`. There is no
 * limit on the whole read. The caller gets its answer even when the request
 * itself never ends. */
export async function failWhenStalled<T>(
  limitMs: number,
  work: (read: ObjectRead) => Promise<T>,
): Promise<T> {
  const request = new AbortController();
  let checksWithoutProgress = 0;
  let received: unknown;
  const read: ObjectRead = {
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
      const error = new ObjectReadStalledError(limitMs);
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
