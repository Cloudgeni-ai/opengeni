/** A database call that got no answer in time; its connection may be dead without a reset. */
export class NoDatabaseAnswerError extends Error {
  constructor(ms: number) {
    super(`no answer within ${ms} ms`);
    this.name = "NoDatabaseAnswerError";
  }
}

/**
 * `promise`'s value, or NoDatabaseAnswerError after `ms`. The call keeps
 * running: `onLate` gets the value if it answers after all.
 */
export async function answerWithin<T>(
  promise: Promise<T>,
  ms: number,
  onLate?: (value: T) => void,
): Promise<T> {
  return await settleWithin(promise, ms, () => {
    if (onLate) void promise.then(onLate, () => undefined);
    throw new NoDatabaseAnswerError(ms);
  });
}

/**
 * `promise`'s value, or after `ms` the value of `late()` (undefined by
 * default); a rejection of `promise` propagates. The promise keeps running.
 */
export async function settleWithin<T, L = undefined>(
  promise: Promise<T> | null | undefined,
  ms: number,
  late?: () => L,
): Promise<T | L> {
  if (!promise) return undefined as L;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
    timer.unref?.();
  });
  try {
    const first = await Promise.race([promise.then((value) => ({ value })), timeout]);
    return first === "late" ? (late ? late() : (undefined as L)) : first.value;
  } finally {
    clearTimeout(timer);
  }
}
