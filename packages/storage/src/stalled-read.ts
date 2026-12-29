import { failWhenStalled, type FollowedRead } from "@opengeni/network/stalled-read";

/** How long a read may always go without receiving anything. It ends at most a
 * quarter later. */
export const OBJECT_READ_STALL_MS = 60_000;

/** Named like a timed-out request, so callers treat it as a store they could
 * not reach. The message never names the object. */
export class ObjectReadStalledError extends Error {
  constructor(limitMs: number) {
    super(`object storage sent nothing for ${limitMs / 1000} seconds`);
    this.name = "TimeoutError";
  }
}

export type ObjectRead = FollowedRead;

/** Run a read of the store and fail it once nothing has arrived for `limitMs`. */
export async function failWhenObjectReadStalls<T>(
  limitMs: number,
  work: (read: ObjectRead) => Promise<T>,
): Promise<T> {
  return await failWhenStalled(limitMs, work, (limit) => new ObjectReadStalledError(limit));
}
