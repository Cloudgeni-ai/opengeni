/**
 * Waits at most `milliseconds` for work that may never settle, such as a
 * request whose connection died while the computer slept. The work itself
 * carries on; only the wait ends, with an error.
 */
export function within<T>(milliseconds: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`No answer after ${milliseconds} ms`)),
      milliseconds,
    );
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
